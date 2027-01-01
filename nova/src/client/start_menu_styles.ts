const STYLE_ID = 'nova-start-menu-styles';

export const PILOT_STATS_RED = '#98000e';

export const PANEL_STYLE = `
  box-sizing: border-box;
  border: 2px solid #5a5753;
  border-right-color: #1a1918;
  border-bottom-color: #1a1918;
  border-radius: 0;
  background:
    repeating-linear-gradient(
      0deg,
      rgba(255, 255, 255, .025) 0 1px,
      rgba(0, 0, 0, .06) 1px 3px
    ),
    linear-gradient(180deg, #4b4a48 0%, #383736 16%, #2b2a29 84%, #3c3a38 100%);
  box-shadow:
    inset 1px 1px 0 rgba(215, 212, 204, .28),
    inset -1px -1px 0 rgba(10, 10, 10, .88),
    0 8px 28px rgba(0, 0, 0, .92);
`;

const START_MENU_CSS = `
.nova-menu-root {
  position: fixed; inset: 0; z-index: 1000; overflow: auto;
  display: flex; align-items: center; justify-content: center;
  padding: 0; box-sizing: border-box;
  color: #e2e4ea; font-family: Charcoal, Geneva, Arial, sans-serif;
  background-color: #020305;
  background-image:
    radial-gradient(1.5px 1.5px at 19px 27px, rgba(240, 246, 255, .92) 0 45%, rgba(240, 246, 255, 0) 100%),
    radial-gradient(1.2px 1.2px at 74px 58px, rgba(192, 214, 255, .78) 0 45%, rgba(192, 214, 255, 0) 100%),
    radial-gradient(1.3px 1.3px at 108px 18px, rgba(255, 240, 212, .72) 0 45%, rgba(255, 240, 212, 0) 100%),
    radial-gradient(1.1px 1.1px at 44px 102px, rgba(212, 224, 244, .64) 0 45%, rgba(212, 224, 244, 0) 100%),
    radial-gradient(1.4px 1.4px at 96px 94px, rgba(232, 240, 255, .82) 0 45%, rgba(232, 240, 255, 0) 100%),
    radial-gradient(1.6px 1.6px at 31px 141px, rgba(244, 248, 255, .90) 0 45%, rgba(244, 248, 255, 0) 100%),
    radial-gradient(1.2px 1.2px at 136px 49px, rgba(182, 206, 248, .74) 0 45%, rgba(182, 206, 248, 0) 100%),
    radial-gradient(1.1px 1.1px at 84px 156px, rgba(200, 212, 232, .62) 0 45%, rgba(200, 212, 232, 0) 100%),
    radial-gradient(1.4px 1.4px at 158px 119px, rgba(255, 234, 200, .70) 0 45%, rgba(255, 234, 200, 0) 100%),
    radial-gradient(1.2px 1.2px at 12px 86px, rgba(224, 234, 250, .68) 0 45%, rgba(224, 234, 250, 0) 100%),
    radial-gradient(1.7px 1.7px at 63px 201px, rgba(236, 244, 255, .88) 0 45%, rgba(236, 244, 255, 0) 100%),
    radial-gradient(1.2px 1.2px at 198px 72px, rgba(188, 210, 252, .72) 0 45%, rgba(188, 210, 252, 0) 100%),
    radial-gradient(1.3px 1.3px at 149px 184px, rgba(230, 238, 252, .76) 0 45%, rgba(230, 238, 252, 0) 100%),
    radial-gradient(1.1px 1.1px at 214px 212px, rgba(210, 220, 238, .58) 0 45%, rgba(210, 220, 238, 0) 100%),
    radial-gradient(circle at 50% 45%, #07080d 0%, #020306 64%, #000000 100%);
  background-size:
    127px 127px,
    127px 127px,
    127px 127px,
    127px 127px,
    127px 127px,
    173px 173px,
    173px 173px,
    173px 173px,
    173px 173px,
    173px 173px,
    229px 229px,
    229px 229px,
    229px 229px,
    229px 229px,
    100% 100%;
  background-repeat:
    repeat, repeat, repeat, repeat, repeat,
    repeat, repeat, repeat, repeat, repeat,
    repeat, repeat, repeat, repeat,
    no-repeat;
}
.nova-menu-root.nova-escape-root {
  display: none; align-items: center; justify-content: center;
  padding: 12px;
  background: rgba(0, 0, 0, .82);
}
.nova-menu-scene {
  position: relative;
  width: min(96vw, 1024px);
  max-width: 1024px;
  display: flex; align-items: center; justify-content: center;
}
.nova-menu-scene:not(.is-retail) {
  padding: 12px;
  box-sizing: border-box;
}
.nova-menu-scene.is-retail {
  aspect-ratio: 4 / 3;
  width: min(100vw, calc(100vh * 4 / 3));
  width: min(100dvw, calc(100dvh * 4 / 3));
  max-width: none;
  max-height: 100vh;
  max-height: 100dvh;
  container-type: inline-size;
  background: #000000 center / 100% 100% no-repeat;
  box-shadow:
    -14px 0 24px -6px rgba(0, 0, 0, .92),
    14px 0 24px -6px rgba(0, 0, 0, .92),
    0 10px 40px rgba(0, 0, 0, .94);
}
.nova-menu-content {
  position: relative; width: 100%;
  display: flex; align-items: center; justify-content: center;
  text-align: center;
}
.nova-menu-scene.is-retail > .nova-menu-content.is-retail-home {
  position: absolute; inset: 0; display: block;
}
.nova-menu-scene.is-retail > .nova-menu-content.is-retail-home::after {
  content: '';
  position: absolute; inset: 0;
  pointer-events: none;
  z-index: 4;
  box-shadow:
    inset 24px 0 28px -12px rgba(0, 0, 0, .92),
    inset -24px 0 28px -12px rgba(0, 0, 0, .92);
}
.nova-menu-content.nova-menu-fallback-content {
  display: flex; align-items: center; justify-content: center;
}
.nova-sr-only {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
}

/* Authentic EV Nova weathered brushed-steel panel & pure #000000 CRT well */
.nova-panel { ${PANEL_STYLE} }
.nova-well,
.nova-field {
  box-sizing: border-box;
  border: 1px solid #4e4d49;
  border-top-color: #1c1b1a;
  border-left-color: #1c1b1a;
  border-radius: 0;
  background: #000000;
  box-shadow: inset 0 2px 6px rgba(0, 0, 0, .92);
}

/* EV Nova PICT 7500-7508 capsule socket housing a deep ruby-crimson glass lozenge */
.nova-btn {
  box-sizing: border-box;
  min-height: 30px;
  margin: 4px;
  padding: 6px 20px;
  border: 1px solid #2c0706;
  border-radius: 3px;
  color: #ffffff;
  cursor: pointer;
  font: 700 13px/1.1 Charcoal, Geneva, Arial, sans-serif;
  letter-spacing: .07em;
  text-shadow: 0 1px 2px #000000;
  background: linear-gradient(180deg, #98211c 0%, #720e0b 46%, #4b0806 88%, #681411 100%);
  box-shadow:
    inset 0 1px 0 rgba(255, 214, 206, .34),
    inset 0 -2px 2px rgba(24, 0, 0, .86),
    inset 0 0 0 1px rgba(168, 38, 32, .45),
    0 0 0 2px #141416,
    0 0 0 3px #605e59,
    0 0 0 4px #1a1918,
    0 3px 6px rgba(0, 0, 0, .86);
  transition: background 90ms ease, color 90ms ease, box-shadow 90ms ease;
}
.nova-btn:hover:not(:disabled) {
  border-color: #46100e;
  background: linear-gradient(180deg, #b52b24 0%, #8a1511 46%, #5d0b08 88%, #7d1b17 100%);
  box-shadow:
    inset 0 1px 0 rgba(255, 226, 218, .44),
    inset 0 -2px 2px rgba(24, 0, 0, .84),
    inset 0 0 0 1px rgba(208, 60, 52, .55),
    0 0 0 2px #141416,
    0 0 0 3px #827f78,
    0 0 0 4px #1a1918,
    0 3px 7px rgba(0, 0, 0, .9);
}
.nova-btn:active:not(:disabled) {
  border-color: #1c0303;
  color: #e6dad6;
  background: linear-gradient(180deg, #270303 0%, #380404 54%, #4c0908 100%);
  box-shadow:
    inset 0 2px 4px rgba(0, 0, 0, .92),
    inset 0 -1px 0 rgba(168, 42, 36, .25),
    0 0 0 2px #141416,
    0 0 0 3px #52504c,
    0 0 0 4px #1a1918;
}
.nova-btn:focus-visible {
  outline: 2px solid #e8df7a;
  outline-offset: 5px;
}
.nova-btn:disabled {
  border-color: #242426;
  color: #66686d;
  cursor: default;
  text-shadow: none;
  background: linear-gradient(180deg, #1b1b1d 0%, #0d0d0e 56%, #161618 100%);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, .06),
    inset 0 -1px 2px rgba(0, 0, 0, .9),
    0 0 0 2px #141416,
    0 0 0 3px #484744,
    0 0 0 4px #1a1918;
}
.nova-btn-wide { min-width: 144px; }
.nova-btn-back { min-width: 156px; }
.nova-btn-full { width: calc(100% - 8px); }
.nova-btn-compact { width: calc(100% - 8px); min-height: 28px; padding: 5px 12px; font-size: 12px; }
.nova-btn-mini { min-height: 22px; margin: 2px 4px; padding: 3px 12px; font-size: 11px; letter-spacing: .04em; }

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
.nova-retail-btn:focus-visible { outline: 1px solid #e8df7a; outline-offset: 2px; }
.nova-retail-btn:disabled { opacity: .48; filter: grayscale(.8); cursor: default; }

.nova-pilot-stats {
  position: absolute;
  left: 32.8125%; top: 79.1667%; width: 38.2813%;
  display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr);
  justify-content: space-between; gap: 0 min(1.2vw, 1.6vh); color: ${PILOT_STATS_RED};
  text-align: left; font: clamp(0.625rem, min(1.08vw, 1.44vh), 1.25rem)/1.25 Geneva, Arial, sans-serif;
  text-shadow: 0 0 1px #280000;
}
.nova-pilot-stats dl { margin: 0; padding: 0; }
.nova-pilot-stats dl > div { margin: 0 0 min(0.5vw, 0.6667vh); }
.nova-pilot-stats dt, .nova-pilot-stats dd { margin: 0; font-weight: 400; }
.nova-pilot-death {
  grid-column: 1 / -1; margin: 1px 0 0; color: ${PILOT_STATS_RED};
  font: clamp(0.625rem, min(1.02vw, 1.36vh), 1.1875rem)/1.25 Geneva, Arial, sans-serif;
}
.nova-pilot-quarantine {
  position: absolute;
  left: 29.2969%; top: 78.6458%; width: 41.4063%; margin: 0;
  color: ${PILOT_STATS_RED}; font: clamp(0.6875rem, min(1.12vw, 1.4933vh), 1.3125rem)/1.3 Geneva, Arial, sans-serif;
}
@supports (font-size: 1cqi) {
  .nova-pilot-stats {
    gap: 0 1.2cqi;
    font-size: clamp(0.625rem, 1.08cqi, 1.25rem);
  }
  .nova-pilot-stats dl > div { margin: 0 0 0.5cqi; }
  .nova-pilot-death { font-size: clamp(0.625rem, 1.02cqi, 1.1875rem); }
  .nova-pilot-quarantine { font-size: clamp(0.6875rem, 1.12cqi, 1.3125rem); }
}
.nova-pilot-target-pict {
  position: absolute;
  left: 50.1953%; top: 87.7604%; width: auto; height: auto;
  max-width: 11%; max-height: 7.3%; transform: translate(-50%, -50%);
  object-fit: contain; pointer-events: none;
}

/* Fallback / compact start menu panel */
.nova-fallback-panel {
  width: min(94vw, 520px);
  padding: 14px 16px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.nova-fallback-header {
  padding: 10px 14px;
}
.nova-fallback-title {
  margin: 0;
  color: #e8df7a;
  letter-spacing: .12em;
  text-transform: uppercase;
  font-size: clamp(16px, 3.6vw, 22px);
  text-shadow: 0 1px 0 #000000;
}
.nova-fallback-well {
  padding: 14px 14px 16px;
}
.nova-fallback-notice {
  margin: 0 0 12px;
  color: #d65a4e;
  font: 12px/1.35 Geneva, Arial, sans-serif;
}
.nova-fallback-actions {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px 14px;
  align-items: center;
}

/* 4-bay riveted EV Nova Realm Console backed by /assets/evn_ui_realm_bar.webp */
.nova-mode-selector {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  font-family: Charcoal, Geneva, Arial, sans-serif;
}
.nova-mode-retail {
  position: absolute;
  left: 50%;
  top: 2.2%;
  bottom: auto;
  transform: translateX(-50%);
  width: 34.4%;
  z-index: 3;
}
.nova-mode-fallback {
  width: 100%;
  margin-top: 2px;
}
.nova-realm-console {
  position: relative;
  width: 100%;
  max-width: 420px;
  aspect-ratio: 420 / 92;
  background-color: #2f2e2d;
  background-image:
    url("/assets/evn_ui_realm_bar.webp"),
    linear-gradient(180deg, #4b4a48 0%, #343332 55%, #2a2928 100%);
  background-position: center;
  background-size: 100% 100%;
  background-repeat: no-repeat;
  user-select: none;
}
.nova-mode-retail .nova-realm-console {
  max-width: none;
}
.nova-realm-header {
  position: absolute;
  left: 6.905%;
  top: 14.130%;
  width: 86.190%;
  height: 17.391%;
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
  color: #e8df7a;
  font: 700 clamp(0.5rem, min(0.86vw, 1.1467vh), 1.0625rem)/1 Charcoal, Geneva, Arial, sans-serif;
  letter-spacing: .16em;
  text-transform: uppercase;
  overflow: hidden;
  white-space: nowrap;
}
.nova-mode-fallback .nova-realm-header {
  font-size: clamp(0.5rem, 2vw, 0.625rem);
}
.nova-realm-bay {
  position: absolute;
  top: 39.130%;
  height: 46.739%;
  box-sizing: border-box;
  margin: 0;
  padding: 0 2px;
  border: 0;
  border-radius: 0;
  background: #000000;
  color: #a8acb4;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  text-align: center;
  overflow: hidden;
  font: 400 clamp(0.46875rem, min(0.94vw, 1.2533vh), 1.125rem)/1.1 Geneva, Arial, sans-serif;
  letter-spacing: .04em;
  text-transform: uppercase;
  transition: background 90ms ease, color 90ms ease;
}
.nova-mode-fallback .nova-realm-bay {
  font-size: clamp(0.5625rem, 2.2vw, 0.6875rem);
}
@supports (font-size: 1cqi) {
  .nova-mode-retail .nova-realm-header {
    font-size: clamp(0.5rem, 0.86cqi, 1.0625rem);
  }
  .nova-mode-retail .nova-realm-bay {
    font-size: clamp(0.46875rem, 0.94cqi, 1.125rem);
  }
}
.nova-realm-bay-0 { left: 6.905%; width: 20.238%; }
.nova-realm-bay-1 { left: 29.048%; width: 20.000%; }
.nova-realm-bay-2 { left: 50.952%; width: 20.000%; }
.nova-realm-bay-3 { left: 72.857%; width: 20.238%; }
.nova-realm-bay:hover {
  background: #1b0c0c;
  color: #e2e4ea;
}
.nova-realm-bay[aria-checked="true"] {
  background: linear-gradient(180deg, #7d1917 0%, #6b1414 55%, #4a0b0b 100%);
  color: #ffffff;
  font-weight: 700;
  text-shadow: 0 1px 1px #000000;
  box-shadow:
    inset 0 1px 0 rgba(255, 200, 192, .24),
    inset 0 -1px 0 rgba(0, 0, 0, .85),
    inset 0 0 0 1px #9c2b28;
}
.nova-realm-bay:focus-visible {
  outline: 1px solid #e8df7a;
  outline-offset: -1px;
  z-index: 2;
}

/* Matching riveted brushed-steel Conquest faction sub-bar */
.nova-faction-bar {
  box-sizing: border-box;
  width: min(100%, 420px);
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 2px 8px;
  border: 1px solid #585754;
  border-right-color: #1c1c1e;
  border-bottom-color: #1c1c1e;
  border-radius: 0;
  background: linear-gradient(180deg, #3c3e42 0%, #27282b 58%, #1d1e21 100%);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, .18),
    inset 0 -1px 0 rgba(0, 0, 0, .85),
    0 2px 6px rgba(0, 0, 0, .85);
}
.nova-mode-retail .nova-faction-bar {
  width: 100%;
  max-width: none;
}
.nova-faction-label {
  color: #e8df7a;
  font: 700 clamp(0.5rem, min(0.84vw, 1.12vh), 1rem)/1 Charcoal, Geneva, Arial, sans-serif;
  letter-spacing: .12em;
  text-transform: uppercase;
}
.nova-mode-fallback .nova-faction-label {
  font-size: 0.625rem;
}
.nova-faction-btn {
  box-sizing: border-box;
  padding: 2px 9px;
  border: 1px solid #484a4f;
  border-radius: 0;
  background: #000000;
  color: #a8acb4;
  cursor: pointer;
  font: 400 clamp(0.5rem, min(0.88vw, 1.1733vh), 1.0625rem)/1.2 Geneva, Arial, sans-serif;
  letter-spacing: .05em;
  text-transform: uppercase;
  transition: background 90ms ease, border-color 90ms ease, color 90ms ease;
}
.nova-mode-fallback .nova-faction-btn {
  padding: 3px 12px;
  font-size: 0.6875rem;
}
@supports (font-size: 1cqi) {
  .nova-mode-retail .nova-faction-label {
    font-size: clamp(0.5rem, 0.84cqi, 1rem);
  }
  .nova-mode-retail .nova-faction-btn {
    font-size: clamp(0.5rem, 0.88cqi, 1.0625rem);
  }
}
.nova-faction-btn:hover {
  color: #ffffff;
  border-color: #777a82;
}
.nova-faction-btn[data-conquest-faction="federation"][aria-pressed="true"] {
  border-color: #4672b0;
  background: linear-gradient(180deg, #3b6096 0%, #27426b 100%);
  color: #ffffff;
  font-weight: 700;
  box-shadow: inset 0 1px 0 rgba(180, 210, 245, .28);
}
.nova-faction-btn[data-conquest-faction="auroran"][aria-pressed="true"] {
  border-color: #9e2b27;
  background: linear-gradient(180deg, #87231f 0%, #5c1412 100%);
  color: #ffffff;
  font-weight: 700;
  box-shadow: inset 0 1px 0 rgba(245, 180, 175, .26);
}
.nova-faction-btn:focus-visible {
  outline: 1px solid #e8df7a;
  outline-offset: 1px;
}

/* Framed weathered brushed-steel dialogs backed by /assets/evn_ui_modal_frame.webp (680x510, 4:3) */
.nova-dialog {
  position: relative;
  z-index: 2;
  text-align: center;
  max-height: min(92vh, 640px);
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
.nova-dialog-framed {
  aspect-ratio: 680 / 510;
  padding: 0;
  border: 0;
  border-radius: 0;
  background-color: #2f2e2d;
  background-image:
    url("/assets/evn_ui_modal_frame.webp"),
    linear-gradient(180deg, #4b4a48 0%, #343332 50%, #2a2928 100%);
  background-position: center;
  background-size: 100% 100%;
  background-repeat: no-repeat;
  box-shadow:
    inset 0 0 0 1px #5a5753,
    0 12px 36px rgba(0, 0, 0, .94);
}
.nova-dialog-name { width: min(94vw, 520px, calc(90vh * 4 / 3)); }
.nova-dialog-open { width: min(94vw, 680px, calc(90vh * 4 / 3)); }
.nova-dialog-prefs { width: min(94vw, 720px, calc(90vh * 4 / 3)); }
.nova-dialog-about { width: min(94vw, 680px, calc(90vh * 4 / 3)); }
.nova-dialog-quit { width: min(94vw, 500px, calc(90vh * 4 / 3)); }
.nova-dialog-recovery { width: min(94vw, 540px, calc(90vh * 4 / 3)); }
.nova-escape-card { width: min(92vw, 480px, calc(88vh * 4 / 3)); }

/* Exact baked well coordinates of evn_ui_modal_frame.webp */
.nova-dialog-framed > .nova-dialog-header {
  position: absolute;
  left: 2.8%;
  top: 4.5%;
  width: 93.8%;
  height: 9.4%;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0 14px;
  overflow: hidden;
  background: #000000;
}
.nova-dialog-framed > .nova-dialog-body {
  position: absolute;
  left: 3.1%;
  top: 17.3%;
  width: 93.5%;
  height: 61.4%;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  padding: 10px 14px;
  overflow-y: auto;
  text-align: left;
  background: #000000;
}
.nova-dialog-framed > .nova-dialog-body.nova-dialog-body-center {
  align-items: center;
  justify-content: flex-start;
  text-align: center;
  gap: 10px;
  padding: 16px 24px;
}
.nova-dialog-framed > .nova-dialog-body.nova-dialog-body-center > :first-child {
  margin-top: auto;
}
.nova-dialog-framed > .nova-dialog-body.nova-dialog-body-center > :last-child {
  margin-bottom: auto;
}
.nova-dialog-framed > .nova-dialog-footer {
  position: absolute;
  left: 3.1%;
  top: 80.0%;
  width: 93.5%;
  height: 19.4%;
  box-sizing: border-box;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 14px;
  padding: 4px 12px;
}

.nova-dialog-heading {
  margin: 0;
  color: #e8df7a;
  font-size: clamp(14px, 2.2vw, 19px);
  letter-spacing: .14em;
  text-transform: uppercase;
  text-shadow: 0 1px 0 #000000;
  flex: 0 0 auto;
}
.nova-dialog-heading-solo { margin: 0; }
.nova-dialog-subtitle {
  margin: 0 0 8px;
  color: #b8bcc4;
  font: 12.5px/1.4 Geneva, Arial, sans-serif;
  flex: 0 0 auto;
}
.nova-dialog-body-center .nova-dialog-subtitle {
  margin: 0 0 6px;
  font-size: 14px;
}
.nova-dialog-actions {
  display: flex;
  flex: 0 0 auto;
  flex-wrap: wrap;
  justify-content: center;
  align-items: center;
  gap: 14px;
}
.nova-dialog-actions-single {
  display: flex;
  flex: 0 0 auto;
  justify-content: center;
  align-items: center;
}
.nova-dialog-status {
  min-height: 16px;
  margin: 6px 0 0;
  color: #e8df7a;
  font: 12px/1.3 Geneva, Arial, sans-serif;
  text-align: center;
  flex: 0 0 auto;
}

.nova-input,
.nova-name-input {
  box-sizing: border-box;
  width: 100%;
  max-width: 380px;
  height: 40px;
  margin: 4px 0 0;
  padding: 6px 12px;
  color: #ffffff;
  caret-color: #e8df7a;
  background: #000000;
  border: 1px solid #6b6a66;
  border-radius: 0;
  outline: 0;
  font: 16px Geneva, Arial, sans-serif;
  box-shadow: inset 0 2px 6px rgba(0, 0, 0, .92);
}
.nova-input:focus,
.nova-name-input:focus {
  border-color: #e8df7a;
  box-shadow: inset 0 2px 6px rgba(0, 0, 0, .92), 0 0 0 1px #e8df7a;
}

.nova-escape-heading { color: #e8df7a; }
.nova-escape-subtitle {
  margin: 0;
  color: #b8bcc4;
  font: 13px/1.45 Geneva, Arial, sans-serif;
}

/* Recovery alertdialog overlay (spaceport_plugin.ts) */
.nova-recovery-backdrop {
  position: fixed;
  inset: 0;
  z-index: 10000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  box-sizing: border-box;
  background: rgba(0, 0, 0, .82);
  color: #e2e4ea;
  font-family: Charcoal, Geneva, Arial, sans-serif;
}
.nova-recovery-message {
  margin: 0;
  color: #e2e4ea;
  font: 13px/1.5 Geneva, Arial, sans-serif;
  overflow-wrap: anywhere;
}

/* EV Nova steel-gray on pure #000000 custom scrollbars (Modern Web Guidance compliant) */
.nova-dialog-body,
.nova-pilot-list,
.nova-prefs-controls-list,
.nova-about-scroll,
.nova-load-error-body {
  --scrollbar-thumb: #787b82;
  --scrollbar-track: #000000;
  scrollbar-width: thin;
  scrollbar-color: var(--scrollbar-thumb) var(--scrollbar-track);
}
@supports not (scrollbar-color: auto) {
  .nova-dialog-body,
  .nova-pilot-list,
  .nova-prefs-controls-list,
  .nova-about-scroll,
  .nova-load-error-body {
    scrollbar-width: auto;
  }
  .nova-dialog-body::-webkit-scrollbar,
  .nova-pilot-list::-webkit-scrollbar,
  .nova-prefs-controls-list::-webkit-scrollbar,
  .nova-about-scroll::-webkit-scrollbar,
  .nova-load-error-body::-webkit-scrollbar {
    width: 10px;
    height: 10px;
  }
  .nova-dialog-body::-webkit-scrollbar-track,
  .nova-pilot-list::-webkit-scrollbar-track,
  .nova-prefs-controls-list::-webkit-scrollbar-track,
  .nova-about-scroll::-webkit-scrollbar-track,
  .nova-load-error-body::-webkit-scrollbar-track {
    background: var(--scrollbar-track);
  }
  .nova-dialog-body::-webkit-scrollbar-thumb,
  .nova-pilot-list::-webkit-scrollbar-thumb,
  .nova-prefs-controls-list::-webkit-scrollbar-thumb,
  .nova-about-scroll::-webkit-scrollbar-thumb,
  .nova-load-error-body::-webkit-scrollbar-thumb {
    background: var(--scrollbar-thumb);
    border: 1px solid #2b2c30;
  }
}

.nova-pilot-list {
  flex: 1 1 auto;
  min-height: 0;
  padding: 6px;
  overflow-y: auto;
  text-align: left;
}
.nova-pilot-row {
  box-sizing: border-box;
  display: grid;
  width: 100%;
  margin: 0 0 5px;
  padding: 8px 10px;
  grid-template-columns: 1.2fr 1fr;
  gap: 4px 14px;
  border: 1px solid #35363a;
  border-radius: 0;
  color: #e2e4ea;
  cursor: pointer;
  text-align: left;
  background: #0a0b0d;
  font-family: Geneva, Arial, sans-serif;
}
.nova-pilot-row:hover {
  border-color: #6b6e76;
  background: #14161a;
}
.nova-pilot-row[aria-checked="true"] {
  border-color: #e8df7a;
  background: linear-gradient(90deg, #5a1210 0%, #2a0908 100%);
}
.nova-pilot-row:focus-visible {
  outline: 1px solid #e8df7a;
  outline-offset: -1px;
}
.nova-pilot-row.nova-pilot-deceased { opacity: .72; }
.nova-pilot-name { color: #ffffff; font-size: 14px; letter-spacing: .04em; }
.nova-pilot-kind { color: #a8acb4; font-size: 10.5px; text-align: right; letter-spacing: .05em; }
.nova-pilot-kind-dead { color: #d96b62; }
.nova-pilot-date { font-size: 11.5px; color: #a8acb4; }
.nova-pilot-loc { font-size: 11.5px; color: #e8df7a; text-align: right; }
.nova-pilot-empty {
  margin: 48px 20px;
  color: #a8acb4;
  font: 14px/1.5 Geneva, Arial, sans-serif;
  text-align: center;
}

.nova-prefs-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
  margin-bottom: 8px;
  text-align: left;
  flex: 0 0 auto;
}
.nova-prefs-box { padding: 8px 10px; }
.nova-prefs-label {
  display: flex;
  justify-content: space-between;
  margin: 0;
  color: #e8df7a;
  font: 11.5px Charcoal, Geneva, Arial, sans-serif;
  letter-spacing: .08em;
}
.nova-prefs-display-heading { margin-bottom: 6px; }

/* Native range slider styled in brushed steel + EV Nova crimson fill (separate WebKit/Firefox rules) */
.nova-prefs-range {
  --slider-track-size: 8px;
  --slider-thumb-size: 16px;
  --slider-track-color: #16171a;
  --slider-fill-color: #8e1b18;
  --slider-thumb-color: #8d8f94;
  --slider-direction: to right;
  --attr-min: 0;
  --attr-max: 100;
  --control-value: 100;
  --slider-progress: calc(
    progress(var(--control-value), var(--attr-min), var(--attr-max)) * 100%
  );
  appearance: none;
  inline-size: 100%;
  block-size: 24px;
  margin: 6px 0 0;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  cursor: pointer;
}
@supports not (opacity: progress(1, 0, 100)) {
  .nova-prefs-range {
    --slider-progress: calc(
      (var(--control-value) - var(--attr-min)) /
      (var(--attr-max) - var(--attr-min)) * 100%
    );
  }
}
.nova-prefs-range::-webkit-slider-runnable-track {
  block-size: var(--slider-track-size);
  border: 1px solid #4e5056;
  border-radius: 0;
  background: linear-gradient(
    var(--slider-direction),
    var(--slider-fill-color) var(--slider-progress),
    var(--slider-track-color) var(--slider-progress)
  );
}
.nova-prefs-range::-webkit-slider-thumb {
  -webkit-appearance: none;
  appearance: none;
  inline-size: 12px;
  block-size: var(--slider-thumb-size);
  margin-block-start: calc((var(--slider-track-size) - var(--slider-thumb-size)) / 2 - 1px);
  border: 1px solid #c6c8ce;
  border-right-color: #2c2d30;
  border-bottom-color: #2c2d30;
  border-radius: 0;
  background: linear-gradient(180deg, #9fa1a6 0%, #6d6f75 100%);
}
.nova-prefs-range::-moz-range-track {
  block-size: var(--slider-track-size);
  border: 1px solid #4e5056;
  border-radius: 0;
  background: var(--slider-track-color);
}
.nova-prefs-range::-moz-range-progress {
  block-size: var(--slider-track-size);
  border-radius: 0;
  background: var(--slider-fill-color);
}
.nova-prefs-range::-moz-range-thumb {
  inline-size: 12px;
  block-size: var(--slider-thumb-size);
  border: 1px solid #c6c8ce;
  border-right-color: #2c2d30;
  border-bottom-color: #2c2d30;
  border-radius: 0;
  background: linear-gradient(180deg, #9fa1a6 0%, #6d6f75 100%);
}
.nova-prefs-range:focus-visible {
  outline: 2px solid #e8df7a;
  outline-offset: 2px;
}

.nova-prefs-fs-status {
  min-height: 13px;
  margin: 4px 0 0;
  color: #a8acb4;
  font: 10.5px Geneva, Arial, sans-serif;
  text-align: center;
}
.nova-prefs-compat {
  margin-bottom: 8px;
  padding: 6px 10px;
  text-align: left;
  color: #b6b9c0;
  font: 11px/1.38 Geneva, Arial, sans-serif;
  flex: 0 0 auto;
}
.nova-prefs-compat strong { color: #e8df7a; letter-spacing: .08em; }
.nova-prefs-controls-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 6px;
  margin: 0 2px 5px;
  color: #e8df7a;
  font: 11.5px Charcoal, Geneva, Arial, sans-serif;
  letter-spacing: .08em;
  flex: 0 0 auto;
}
.nova-prefs-readonly { color: #9ea2ab; font-size: 10.5px; }
.nova-prefs-controls-list {
  flex: 1 1 auto;
  min-height: 72px;
  padding: 6px 10px 12px;
  overflow-y: auto;
  display: grid;
  grid-template-columns: 1fr 1fr;
  column-gap: 20px;
  align-content: start;
  text-align: left;
}
.nova-prefs-control-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  padding: 4px 0;
  border-bottom: 1px solid #222328;
  color: #c8cbd2;
  font: 11.5px Geneva, Arial, sans-serif;
}
.nova-prefs-kbd {
  min-width: 74px;
  padding: 2px 7px;
  border: 1px solid #55575d;
  border-radius: 0;
  background: #0d0e11;
  color: #d8dae0;
  cursor: pointer;
  white-space: nowrap;
  text-align: center;
  font: 11px Geneva, Arial, sans-serif;
}
.nova-prefs-kbd:hover {
  border-color: #8c8f96;
  color: #ffffff;
}
.nova-prefs-kbd.is-customized {
  color: #e8df7a;
  border-color: #a89e48;
  background: #1a1708;
}
.nova-prefs-kbd.is-capturing {
  color: #ffffff;
  border-color: #e8df7a;
  background: #6b1414;
}
.nova-prefs-kbd:focus-visible {
  outline: 1px solid #e8df7a;
  outline-offset: 1px;
}

.nova-about-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 4px 6px 6px;
}
.nova-about-credits {
  padding: 12px 14px;
  color: #c8cbd2;
  font: 13px/1.5 Geneva, Arial, sans-serif;
  text-align: left;
}
.nova-about-credits h3 {
  margin: 0 0 4px;
  color: #e8df7a;
  font-size: 13.5px;
  letter-spacing: .08em;
}
.nova-about-credits h3.nova-about-build-heading { font-size: 12px; }
.nova-about-credits p { margin: 0 0 10px; }
.nova-about-credits p.nova-about-links { margin-bottom: 12px; }
.nova-about-credits p.nova-about-build {
  margin: 0;
  font-size: 11.5px;
  color: #b8bcc4;
  line-height: 1.4;
}
.nova-about-credits a { color: #e8df7a; }
.nova-about-sep { color: #6c6f76; }
.nova-about-meta { color: #e8df7a; }
.nova-about-note {
  margin: 10px 6px 0;
  color: #8f939c;
  font: 11px/1.38 Geneva, Arial, sans-serif;
  text-align: center;
}

.nova-quit-message {
  margin: 0 10px;
  color: #e2e4ea;
  font: 14.5px/1.5 Geneva, Arial, sans-serif;
}

/* Loading console overlay backed by /assets/evn_ui_loading_frame.webp (520x210) */
.nova-load-overlay {
  position: fixed;
  inset: 0;
  z-index: 1400;
  overflow: auto;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  box-sizing: border-box;
  color: #e2e4ea;
  font-family: Charcoal, Geneva, Arial, sans-serif;
  background: radial-gradient(circle at 50% 42%, #111216 0%, #030305 68%, #000000 100%);
}
.nova-load-frame {
  position: relative;
  width: min(92vw, 520px);
  aspect-ratio: 520 / 210;
  padding: 0;
  border: 0;
  border-radius: 0;
  background-color: #2f2e2d;
  background-image:
    url("/assets/evn_ui_loading_frame.webp"),
    linear-gradient(180deg, #4b4a48 0%, #343332 55%, #2b2a29 100%);
  background-position: center;
  background-size: 100% 100%;
  background-repeat: no-repeat;
  box-shadow:
    inset 0 0 0 1px #5a5753,
    0 12px 36px rgba(0, 0, 0, .94);
  text-align: center;
}
.nova-load-status-well {
  position: absolute;
  left: 2.3%;
  top: 4.8%;
  width: 95.4%;
  height: 36.7%;
  box-sizing: border-box;
  padding: 6px 14px;
  background: #000000;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 5px;
  overflow: hidden;
}
.nova-load-header-row {
  display: flex;
  align-items: center;
  justify-content: center;
  letter-spacing: .12em;
  font-size: clamp(13px, 3.1vw, 17px);
  text-transform: uppercase;
  color: #e8df7a;
  text-shadow: 0 1px 0 #000000;
}
.nova-load-wait-dot {
  display: inline-block;
  width: 0.9em;
  text-align: left;
  animation: novaEnterWait 1s steps(1, end) infinite;
}
.nova-load-meta-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  width: 100%;
  gap: 10px;
  font: clamp(10px, 2.3vw, 12px)/1.2 Geneva, Arial, sans-serif;
  color: #b6b9c0;
  letter-spacing: .04em;
}
.nova-load-detail {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
}
.nova-load-percent {
  flex: 0 0 auto;
  font-weight: 700;
  color: #ffffff;
  font-variant-numeric: tabular-nums;
}
.nova-load-gauge-slot {
  position: absolute;
  left: 2.9%;
  top: 50.0%;
  width: 94.2%;
  height: 11.9%;
  box-sizing: border-box;
  padding: 4px 3px;
  background: #000000;
  display: flex;
  align-items: center;
}
.nova-load-progress {
  appearance: none;
  border: 0 solid;
  border-radius: 0;
  overflow: clip;
  display: block;
  width: 100%;
  height: 100%;
  background: transparent;
}
.nova-load-progress::-webkit-progress-bar {
  background: transparent;
}
.nova-load-progress::-webkit-progress-value {
  background: linear-gradient(180deg, #be342e 0%, #8e1b18 35%, #6e1210 100%);
  box-shadow: inset 0 1px 0 rgba(255, 200, 190, .25), inset 0 -1px 0 #3a0706;
  border-radius: 0;
  transition: inline-size 0.12s ease-out;
}
.nova-load-progress::-moz-progress-bar {
  background: linear-gradient(180deg, #be342e 0%, #8e1b18 35%, #6e1210 100%);
  box-shadow: inset 0 1px 0 rgba(255, 200, 190, .25), inset 0 -1px 0 #3a0706;
  border-radius: 0;
  transition: inline-size 0.12s ease-out;
}
.nova-load-lower-deck {
  position: absolute;
  left: 2.9%;
  top: 65.7%;
  width: 94.2%;
  height: 31.4%;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
}
.nova-load-actions {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
}
.nova-load-error-body {
  display: none;
  margin: 10px 0 0;
  padding: 12px 14px;
  max-height: 45vh;
  overflow-y: auto;
  text-align: left;
  color: #e8d8d4;
  font: 13px/1.5 Geneva, Arial, sans-serif;
  letter-spacing: 0;
  text-transform: none;
  overflow-wrap: anywhere;
}
.nova-load-frame.is-error {
  aspect-ratio: auto;
  padding: 14px 16px 16px;
  border: 2px solid #5a5753;
  border-right-color: #1a1918;
  border-bottom-color: #1a1918;
  background-image:
    repeating-linear-gradient(
      0deg,
      rgba(255, 255, 255, .025) 0 1px,
      rgba(0, 0, 0, .06) 1px 3px
    ),
    linear-gradient(180deg, #4b4a48 0%, #383736 16%, #2b2a29 84%, #3c3a38 100%);
}
.nova-load-frame.is-error > .nova-load-gauge-slot {
  display: none;
}
.nova-load-frame.is-error > .nova-load-status-well {
  position: static;
  width: auto;
  height: auto;
  padding: 8px 12px;
  background: #000000;
  border: 1px solid #4e4d49;
}
.nova-load-frame.is-error > .nova-load-lower-deck {
  position: static;
  width: auto;
  height: auto;
  margin-top: 12px;
}

@keyframes novaEnterWait {
  0%, 49% { opacity: 1; }
  50%, 100% { opacity: 0; }
}

@media (max-width: 640px) {
  .nova-menu-root {
    padding: 8px;
  }
  .nova-menu-scene:not(.is-retail) {
    padding: 0;
  }
  .nova-menu-scene.is-retail {
    aspect-ratio: auto;
    width: 100%;
    max-width: 100%;
    max-height: none;
    background-color: transparent;
    background-image: none !important;
    box-shadow: none;
  }
  .nova-btn {
    min-height: 36px;
    font-size: 13.5px;
    padding: 7px 16px;
  }
  .nova-fallback-panel {
    padding: 12px;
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
  .nova-dialog,
  .nova-dialog-framed {
    width: min(96vw, 540px);
    aspect-ratio: auto;
    max-height: 94vh;
    padding: 12px;
    border: 2px solid #5a5753;
    border-right-color: #1a1918;
    border-bottom-color: #1a1918;
    background-image:
      repeating-linear-gradient(
        0deg,
        rgba(255, 255, 255, .025) 0 1px,
        rgba(0, 0, 0, .06) 1px 3px
      ),
      linear-gradient(180deg, #4b4a48 0%, #383736 16%, #2b2a29 84%, #3c3a38 100%);
    gap: 10px;
  }
  .nova-dialog-open,
  .nova-dialog-prefs,
  .nova-dialog-about {
    height: 92vh;
  }
  .nova-dialog-framed > .nova-dialog-header,
  .nova-dialog-framed > .nova-dialog-body,
  .nova-dialog-framed > .nova-dialog-footer {
    position: static;
    width: auto;
    height: auto;
  }
  .nova-dialog-framed > .nova-dialog-header {
    padding: 8px 10px;
    background: #000000;
    border: 1px solid #4e4d49;
  }
  .nova-dialog-framed > .nova-dialog-body {
    flex: 1 1 auto;
    min-height: 0;
    padding: 10px;
    background: #000000;
    border: 1px solid #4e4d49;
  }
  .nova-dialog-framed > .nova-dialog-footer {
    padding: 4px 0 0;
    flex-direction: column;
    gap: 10px;
  }
  .nova-dialog-heading {
    font-size: 16px;
  }
  .nova-dialog-actions {
    flex-direction: column;
    width: 100%;
  }
  .nova-dialog-actions .nova-btn,
  .nova-dialog-footer .nova-btn {
    width: calc(100% - 8px);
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

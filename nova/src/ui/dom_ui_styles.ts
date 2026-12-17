const STYLE_ID = 'nova-dom-ui-styles';

export const NOVA_PANEL_SURFACE = `
  box-sizing: border-box;
  border: 2px solid #77766f;
  border-radius: 3px;
  background:
    linear-gradient(180deg, rgba(110, 24, 20, .48) 0%, rgba(15, 9, 9, .97) 100%),
    repeating-linear-gradient(0deg, rgba(255, 255, 255, .03) 0 1px, rgba(0, 0, 0, .05) 1px 3px),
    #1a1413;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, .32),
    inset 0 -2px 0 rgba(0, 0, 0, .82),
    0 12px 36px rgba(0, 0, 0, .86);
`;

const DOM_UI_CSS = `
.nova-ui-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1100;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  box-sizing: border-box;
  background: rgba(3, 5, 10, .72);
  backdrop-filter: blur(2px);
  color: #f4f0e4;
  font-family: Geneva, Charcoal, -apple-system, BlinkMacSystemFont, "Segoe UI", Arial, sans-serif;
  font-size: 13px;
  line-height: 1.45;
}
.nova-ui-backdrop.is-hidden {
  display: none;
}

.nova-ui-dialog {
  ${NOVA_PANEL_SURFACE}
  display: flex;
  flex-direction: column;
  width: min(94vw, 680px);
  max-height: min(90vh, 720px);
  color: #f4f0e4;
  overflow: hidden;
  outline: none;
}
.nova-ui-dialog.size-sm { width: min(94vw, 480px); max-height: min(88vh, 520px); }
.nova-ui-dialog.size-md { width: min(94vw, 680px); max-height: min(90vh, 660px); }
.nova-ui-dialog.size-lg { width: min(95vw, 860px); max-height: min(92vh, 720px); }
.nova-ui-dialog.size-xl { width: min(96vw, 980px); max-height: min(92vh, 760px); }

.nova-ui-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  border-bottom: 1px solid rgba(186, 152, 126, .28);
  background: linear-gradient(180deg, rgba(138, 30, 26, .45), rgba(30, 11, 11, .75));
  flex: 0 0 auto;
}
.nova-ui-header-titles {
  min-width: 0;
  flex: 1 1 auto;
}
.nova-ui-title {
  margin: 0;
  color: #f4dcc4;
  font-size: 17px;
  font-weight: 700;
  letter-spacing: .09em;
  text-transform: uppercase;
  text-shadow: 1px 1px 2px #120000;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.nova-ui-subtitle {
  margin: 2px 0 0;
  color: #cbbda9;
  font-size: 12px;
  letter-spacing: .03em;
}
.nova-ui-header-meta {
  flex: 0 0 auto;
  color: #ffd588;
  font-size: 12px;
  letter-spacing: .04em;
  white-space: nowrap;
}
.nova-ui-close {
  flex: 0 0 auto;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 1px solid #85827b;
  border-radius: 2px;
  background: linear-gradient(to bottom, #6f2020, #310a0a);
  color: #f4e6d2;
  font-size: 15px;
  line-height: 1;
  cursor: pointer;
}
.nova-ui-close:hover {
  border-color: #e4c6a4;
  background: linear-gradient(to bottom, #9c2f2a, #4d1010);
}

.nova-ui-body {
  flex: 1 1 auto;
  min-height: 0;
  padding: 14px 16px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.nova-ui-scroll,
.nova-ui-body,
.nova-ui-list,
.nova-ui-detail-pane,
.nova-ui-grid-pane {
  scrollbar-width: thin;
  scrollbar-color: #8f2524 #120b0b;
}
.nova-ui-scroll::-webkit-scrollbar,
.nova-ui-body::-webkit-scrollbar,
.nova-ui-list::-webkit-scrollbar,
.nova-ui-detail-pane::-webkit-scrollbar,
.nova-ui-grid-pane::-webkit-scrollbar {
  width: 9px;
  height: 9px;
}
.nova-ui-scroll::-webkit-scrollbar-track,
.nova-ui-body::-webkit-scrollbar-track,
.nova-ui-list::-webkit-scrollbar-track,
.nova-ui-detail-pane::-webkit-scrollbar-track,
.nova-ui-grid-pane::-webkit-scrollbar-track {
  background: #120b0b;
  border-left: 1px solid rgba(120, 110, 98, .25);
}
.nova-ui-scroll::-webkit-scrollbar-thumb,
.nova-ui-body::-webkit-scrollbar-thumb,
.nova-ui-list::-webkit-scrollbar-thumb,
.nova-ui-detail-pane::-webkit-scrollbar-thumb,
.nova-ui-grid-pane::-webkit-scrollbar-thumb {
  background: linear-gradient(180deg, #8f2524, #521010);
  border: 1px solid #9e7e64;
  border-radius: 2px;
}
.nova-ui-scroll::-webkit-scrollbar-thumb:hover,
.nova-ui-body::-webkit-scrollbar-thumb:hover,
.nova-ui-list::-webkit-scrollbar-thumb:hover,
.nova-ui-detail-pane::-webkit-scrollbar-thumb:hover,
.nova-ui-grid-pane::-webkit-scrollbar-thumb:hover {
  background: linear-gradient(180deg, #b43b31, #761817);
}

.nova-ui-field {
  box-sizing: border-box;
  border: 1px solid #6b655c;
  border-radius: 2px;
  background: linear-gradient(180deg, #090707, #170d0c);
  box-shadow: inset 0 2px 6px rgba(0, 0, 0, .78);
  padding: 10px 12px;
}

.nova-ui-split {
  display: grid;
  grid-template-columns: minmax(210px, 1fr) minmax(260px, 1.35fr);
  gap: 12px;
  flex: 1 1 auto;
  min-height: 0;
}
.nova-ui-split.shop-layout {
  grid-template-columns: minmax(260px, 1.2fr) minmax(240px, 1fr);
}

.nova-ui-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  overflow-y: auto;
  min-height: 160px;
  max-height: 440px;
}
.nova-ui-list-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  box-sizing: border-box;
  padding: 7px 10px;
  border: 1px solid rgba(110, 102, 92, .35);
  border-radius: 2px;
  background: rgba(20, 15, 15, .82);
  color: #ece3d2;
  font: inherit;
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
}
.nova-ui-list-item:hover {
  border-color: #b48a6b;
  background: rgba(74, 24, 22, .62);
}
.nova-ui-list-item.is-selected {
  border-color: #e4a976;
  background: linear-gradient(90deg, #651c19, #311211);
  color: #fff9eb;
  font-weight: 600;
}
.nova-ui-list-item.is-unavailable {
  opacity: .56;
  color: #aba398;
}

.nova-ui-detail-pane {
  display: flex;
  flex-direction: column;
  gap: 10px;
  overflow-y: auto;
  min-height: 160px;
}

.nova-ui-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.nova-ui-tab {
  padding: 5px 12px;
  border: 1px solid #6e675e;
  border-radius: 2px;
  background: linear-gradient(180deg, #271b1a, #140d0d);
  color: #d6c8b6;
  font: inherit;
  font-size: 12px;
  letter-spacing: .05em;
  cursor: pointer;
}
.nova-ui-tab:hover {
  border-color: #c29c7e;
  color: #fff6e6;
}
.nova-ui-tab.is-active {
  border-color: #efb77f;
  background: linear-gradient(180deg, #8f2524, #4b1010);
  color: #fff8e8;
  font-weight: 700;
}

.nova-ui-grid-pane {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(112px, 1fr));
  gap: 8px;
  align-content: start;
  overflow-y: auto;
  min-height: 200px;
  max-height: 440px;
  padding: 8px;
}
.nova-ui-tile {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 8px 6px;
  min-height: 98px;
  border: 1px solid #57514a;
  border-radius: 2px;
  background: linear-gradient(180deg, #161111, #0c0909);
  color: #ede4d4;
  font: inherit;
  font-size: 11.5px;
  text-align: center;
  cursor: pointer;
}
.nova-ui-tile:hover {
  border-color: #b88b6a;
  background: linear-gradient(180deg, #2b1615, #140b0b);
}
.nova-ui-tile.is-selected {
  border-color: #ffd588;
  box-shadow: 0 0 0 1px rgba(255, 213, 136, .45), inset 0 0 12px rgba(180, 48, 36, .4);
  background: linear-gradient(180deg, #521816, #240c0c);
  color: #fffaf0;
}
.nova-ui-tile-img {
  width: 84px;
  height: 54px;
  object-fit: contain;
  display: block;
}
.nova-ui-tile-name {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  line-height: 1.25;
}
.nova-ui-tile-badge {
  position: absolute;
  top: 4px;
  right: 4px;
  padding: 1px 5px;
  border-radius: 2px;
  background: rgba(143, 37, 36, .92);
  border: 1px solid #efb77f;
  color: #fff6e0;
  font-size: 10px;
  font-weight: 700;
}

.nova-ui-preview-art {
  width: 100%;
  max-height: 190px;
  object-fit: contain;
  background: #050406;
  border: 1px solid #4d4640;
  border-radius: 2px;
  display: block;
}

.nova-ui-landscape {
  width: 100%;
  max-height: 270px;
  min-height: 130px;
  object-fit: cover;
  background: radial-gradient(circle at 50% 45%, #241928 0%, #09080f 65%, #030306 100%);
  border: 1px solid #6b655c;
  border-radius: 2px;
  display: block;
}

.nova-ui-kv {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 6px 14px;
}
.nova-ui-kv-item {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 0;
  border-bottom: 1px solid rgba(130, 120, 107, .18);
  font-size: 12px;
}
.nova-ui-kv-label {
  color: #bfa994;
}
.nova-ui-kv-value {
  color: #fff5e2;
  font-weight: 600;
  text-align: right;
}
.nova-ui-kv-value.is-accent { color: #ffd588; }
.nova-ui-kv-value.is-good { color: #7ae598; }
.nova-ui-kv-value.is-danger { color: #ff857a; }

.nova-ui-pre {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: inherit;
  font-size: 12.5px;
  line-height: 1.5;
  color: #efe7d8;
}

.nova-ui-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}
.nova-ui-table th {
  text-align: left;
  padding: 6px 8px;
  color: #d9bea5;
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: .06em;
  border-bottom: 1px solid #59524b;
}
.nova-ui-table th.num,
.nova-ui-table td.num {
  text-align: right;
}
.nova-ui-table tbody tr {
  cursor: pointer;
  border-bottom: 1px solid rgba(110, 102, 92, .2);
}
.nova-ui-table tbody tr:hover {
  background: rgba(88, 28, 24, .4);
}
.nova-ui-table tbody tr.is-selected {
  background: linear-gradient(90deg, rgba(115, 32, 28, .82), rgba(50, 16, 15, .82));
  color: #fff8ea;
  font-weight: 600;
}
.nova-ui-table td {
  padding: 7px 8px;
}

.nova-ui-status {
  padding: 7px 12px;
  border-top: 1px solid rgba(155, 134, 114, .24);
  background: rgba(12, 8, 8, .72);
  color: #ffd588;
  font-size: 12px;
  min-height: 18px;
  flex: 0 0 auto;
  white-space: pre-wrap;
}
.nova-ui-status:empty {
  display: none;
}
.nova-ui-status.is-error { color: #ff8e84; }
.nova-ui-status.is-success { color: #82ea9e; }

.nova-ui-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 10px 16px 12px;
  border-top: 1px solid rgba(176, 146, 120, .25);
  background: rgba(14, 9, 9, .88);
  flex: 0 0 auto;
}
.nova-ui-footer-spacer {
  flex: 1 1 auto;
}

.nova-ui-btn {
  box-sizing: border-box;
  min-height: 34px;
  padding: 6px 15px;
  border: 1px solid #85827b;
  border-radius: 2px;
  color: #fff8e8;
  cursor: pointer;
  font: 13px Charcoal, Geneva, Arial, sans-serif;
  letter-spacing: .06em;
  text-shadow: 1px 1px #140000;
  background:
    linear-gradient(to bottom, rgba(255, 255, 255, .15), transparent 34%),
    linear-gradient(to bottom, #8f2524 0%, #571010 48%, #240606 100%);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, .36),
    inset 0 -2px 0 rgba(0, 0, 0, .72),
    0 2px 4px rgba(0, 0, 0, .55);
}
.nova-ui-btn:hover:not(:disabled) {
  border-color: #e4cfa9;
  background:
    linear-gradient(to bottom, rgba(255, 255, 255, .24), transparent 34%),
    linear-gradient(to bottom, #b43b31 0%, #761817 48%, #3c0a08 100%);
}
.nova-ui-btn:focus-visible {
  outline: 2px solid #efb77f;
  outline-offset: 2px;
}
.nova-ui-btn:disabled {
  opacity: .45;
  cursor: default;
  filter: grayscale(.4);
}
.nova-ui-btn.is-secondary {
  background:
    linear-gradient(to bottom, rgba(255, 255, 255, .1), transparent 34%),
    linear-gradient(to bottom, #3b3532 0%, #241f1e 50%, #151110 100%);
}
.nova-ui-btn.is-secondary:hover:not(:disabled) {
  border-color: #d6c8b6;
  background:
    linear-gradient(to bottom, rgba(255, 255, 255, .18), transparent 34%),
    linear-gradient(to bottom, #544b46 0%, #332c2a 50%, #1f1a19 100%);
}
.nova-ui-btn.is-danger {
  border-color: #c8645a;
  background:
    linear-gradient(to bottom, rgba(255, 255, 255, .16), transparent 34%),
    linear-gradient(to bottom, #a81c1c 0%, #6d0e0e 50%, #340505 100%);
}

.nova-ui-input-row {
  display: flex;
  gap: 8px;
  align-items: center;
}
.nova-ui-input {
  flex: 1 1 auto;
  min-width: 0;
  box-sizing: border-box;
  height: 36px;
  padding: 6px 10px;
  color: #fff8e8;
  caret-color: #f0c2a2;
  background: linear-gradient(#080606, #1c0c0b);
  border: 1px solid #8c8478;
  border-radius: 2px;
  outline: 0;
  font: 13px Geneva, Arial, sans-serif;
  box-shadow: inset 0 2px 5px rgba(0, 0, 0, .82);
}
.nova-ui-input:focus {
  border-color: #efb77f;
  box-shadow: inset 0 2px 5px #000, 0 0 0 2px rgba(148, 44, 30, .5);
}

.nova-ui-spaceport-grid {
  display: grid;
  grid-template-columns: 156px minmax(0, 1fr) 156px;
  gap: 12px;
  align-items: start;
}
.nova-ui-service-col {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.nova-ui-service-col .nova-ui-btn {
  width: 100%;
  min-height: 38px;
}
.nova-ui-spaceport-desc {
  max-height: 220px;
  overflow-y: auto;
}

.nova-ui-info-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.nova-ui-section-title {
  margin: 0 0 6px;
  color: #efb77f;
  font-size: 11.5px;
  font-weight: 700;
  letter-spacing: .08em;
  text-transform: uppercase;
}

.nova-ui-brief-layout {
  display: flex;
  gap: 14px;
  align-items: flex-start;
}
.nova-ui-brief-text {
  flex: 1 1 auto;
  min-width: 0;
  max-height: 340px;
  overflow-y: auto;
}
.nova-ui-brief-graphic {
  flex: 0 0 auto;
  max-width: 130px;
  max-height: 110px;
  object-fit: contain;
  border: 1px solid #5e574f;
  border-radius: 2px;
  background: #060507;
}

@media (max-width: 640px) {
  .nova-ui-backdrop {
    padding: 8px;
  }
  .nova-ui-dialog,
  .nova-ui-dialog.size-sm,
  .nova-ui-dialog.size-md,
  .nova-ui-dialog.size-lg,
  .nova-ui-dialog.size-xl {
    width: 96vw;
    max-height: 94vh;
  }
  .nova-ui-split,
  .nova-ui-split.shop-layout,
  .nova-ui-spaceport-grid,
  .nova-ui-info-grid {
    grid-template-columns: 1fr;
  }
  .nova-ui-service-col {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
  }
  .nova-ui-brief-layout {
    flex-direction: column-reverse;
  }
  .nova-ui-btn {
    min-height: 42px;
    padding: 8px 14px;
  }
  .nova-ui-footer {
    justify-content: stretch;
  }
  .nova-ui-footer .nova-ui-btn {
    flex: 1 1 auto;
  }
}
`;

export function ensureDomUiStyles(): void {
    if (typeof document === 'undefined' || !document.head) {
        return;
    }
    if (document.getElementById(STYLE_ID)) {
        return;
    }
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = DOM_UI_CSS;
    document.head.appendChild(style);
}

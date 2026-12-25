# EV Nova Visual, Sprite & UI Art Direction Bible

> **North Star:** Everything in NovaJS should look as if Ambrosia Software and ATMOS shipped an official online multiplayer expansion for *Escape Velocity: Nova* in 2002–2003 — **weathered brushed-steel naval aviation instrumentation bolted onto pure `#000000` black space**.

---

## 1. UI Chrome & Dialog Architecture

### Authentic EV Nova Material Grammar
- **Chassis Metal:** Horizontally brushed dark pewter/gunmetal steel (`#4e4c49`–`#7b7874`), subtle pitting and faint warm rust/oxidation patina near lower corners, sharp `1px` top-left bright metallic bevel highlight and dark bottom-right shadow bevel, crisp `90°` orthogonal corners (`border-radius: 0`).
- **Interior Wells:** Solid flat pure **`#000000`** CRT display wells framed by crisp `1–2px` recessed inner bevels.
- **Buttons:** Retail 3-slice **`PICT 7500–7508`** (grooved brushed-steel capsule socket housing a deep ruby-crimson glass lozenge `#720e0b`, darker blood-red `#380404` when pressed, black obsidian when disabled) paired with retail UI click sounds (`nova:600` / `nova:601`).
- **Typography:** Crisp `Geneva` / `Charcoal` (`10–13px`), white `#ffffff` for primary data, warm silver `#b8bcc4` for secondary/NPC lines, classic EV Nova phosphor amber-gold `#e8df7a` for active selection/highlights, muted crimson `#e05858` for hazards.
- **Right-Hand Sidebar:** Retail `PICT 700–706` (`194×767`, faction-specific consoles exist for Civilian `700`, Polaris `701`, Federation `702`, Rebel `703`, Auroran `704`, Pirate `705`, Vell-os `706`). On tall monitors, continue seamlessly with a matching weathered-steel extension bay rather than flat navy fill.
- **Flight Messages:** One unified horizontal EV Nova phosphor comm/status line along the bottom of space rather than stacked floating toast cards.

### Retail `PICT` Reuse Priority (Always Check First!)
Before creating any custom frame, check whether an authentic retail EV Nova `PICT` already fits:
- `PICT 8500` (`618×517`): Spaceport landing dialog
- `PICT 8502` (`765×321`): Outfitter / Shipyard `4×5` grid dialog
- `PICT 8503` / `8504` (`263×185`, `266×306`): Bar / Bar+Pict dialogs
- `PICT 8505` / `8517` (`510×201`, `471×155`): Mission BBS / Active Missions
- `PICT 8507` (`614×537`): Full-height CRT + divider + lower-left well + button deck (Ship Info, `[F2]` Tactical Standings, `[F3]` Pilot Directory, Hangar)
- `PICT 8509` (`601×513`): Square map well + right details column (Galaxy Starmap, `[M]` Sol Mega-System Map)
- `PICT 8510` (`426×252`): Trade Center
- `PICT 8511–8513` (`387×219` / `540×295` / `424×259`): Ship / Planet / Escort Comms & Player Chat
- `PICT 8515` (`309×198`): Compact action dialogs (Boarding, Gamble)
- `PICT 8521–8526` (`441px` wide, 3-piece scalable): Text briefings, Mission Offers, Landing Notices, `[F1]` Flight Guide, Match Victory
- `PICT 8000` (`1024×768`): Main Title Screen (dark machined gunmetal + deep crimson glow)

When no retail `PICT` matches (e.g., Start Menu sub-dialogs, Realm Console on `PICT 8000`, Loading Console, Sidebar Extension Bay, Flush Top Instrument Strip, `[Q]` Command Dial), generate a bespoke **weathered brushed-steel empty base frame** with Nano Banana anchored directly to local extracted retail `PICT` reference sheets.

---

## 2. Planets, Stations, Ships & In-Space VFX

- **Orbital Lighting Rule:** Every planet, moon, and orbital hub sprite MUST share EV Nova's signature **top-left directional sunlight** transitioning smoothly into a **pitch-black `#000000` night hemisphere on the bottom-right** (with the night side strictly opaque `alpha = 255` so stars never bleed through dark planetary limbs, while outer space and open orbital ring pockets are cleanly transparent `alpha = 0`).
- **Orbital Hub Structures:** Structures attached to planets must look organic to EV Nova's pre-rendered 2002 3D style and faction-specific:
  - **Earth / Federation:** Clean steel orbital ring (Kane Band).
  - **Mars / Auroran:** Heavy riveted dark-steel & crimson industrial foundry ring/gantries over rusty Martian terrain.
  - **Europa / Polaris:** Organic crystalline teal-violet bio-enclave arcs integrated into fractured icy terrain (not generic glowing rings).
  - **Ceres / Pirate:** Gritty bolted scrap-steel drydock clamps and docking gantries hugging the cratered asteroid body.
  - **Titan / Rebel:** Camouflaged utilitarian steel/olive-green covert ring structures partly veiled in amber nitrogen haze.
  - **Frontier Outposts (Venus / Triton):** Modest buoyant aerostat / cryogenic research infrastructure—distinctly smaller and less militarized than major faction hubs.
- **In-Space Restraint:** Pure black vacuum should stay uncluttered. Keep ship/asteroid damage readouts inside the Targeting CRT or crisp physical hit sparks—NOT floating green health bars, glowing cyan port fog spheres, spinning 34px arcade reticles, or neon floating callsigns.

---

## 3. Hard Banned Visual Anti-Patterns

Flag any PR introducing these as `[VISUAL-DRIFT]`:
1. **Tailwind / Web-App Chrome:** Slate/indigo cards (`#0f172a`, `#1e293b`, `#3b82f6`, `#ef4444`), `border-radius: 999px` glowing pills, Material circular `?` FABs, detached HTML `<form>`s floating outside `PICT` dialogs, unstyled browser `<select>`/`<button>` controls, or 2005 glossy Aqua cyan progress bars.
2. **Unicode Emojis:** Strictly banned anywhere in game UI, notices, or maps. Use crisp monochrome vector glyphs, retail icons, or custom sprite artwork.
3. **Exposed Debug/ML Tags in Normal Gameplay:** Never render `[RL-UNI]`, `[RL-v4]`, `[RL-v3]`, or `[T4 RAIDER]` tags in space or on `[F2]` Standings outside `?debug`.
4. **Generic Glossy 3D / Cyberpunk Neon:** Avoid overly bright holographic cyan/magenta rings, cartoon bubble shields when retail `shän` `shieldImage` exists, or floating text walls obscuring spaceflight.

---

## 4. Local Retail Visual Reference Extraction (Dev Machines Only)

To visually inspect real retail ships, planets, stations, or `PICT`s during review or Nano Banana prompting without touching git:
1. Confirm `/Applications/EV Nova/Nova Files` exists locally.
2. Run a scratch script (under `<appDataDir>/brain/<conversation-id>/scratch/` or `/tmp/`) importing `NovaParse` with `{ novaFiles: 'Nova Files', novaPlugins: 'Nova Plug-ins' }`, bundled via `esbuild` using `scripts/packed_png_plugin.mjs` (`packedPngPlugin(process.cwd())`), and save PNG contact sheets strictly outside the repository.
3. Pass those contact sheets directly to `read_file` or `image-generator` so every generated asset matches authentic 2002 EV Nova proportions, lighting, and brushed-metal patina.

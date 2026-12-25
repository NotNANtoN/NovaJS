---
name: ev-nova-canon
description: >-
  Authoritative Escape Velocity: Nova universe lore, plausible-future design
  principles, faction doctrine, visual/UI art direction, and canon review
  workflow. Use when reviewing pull requests, evaluating gameplay or economy
  proposals, authoring planet/ship/outfit flavor text, designing UI/sprites,
  or checking whether a feature fits plausibly within the EV Nova universe
  (including baseline hard-SF humanity alongside canonical Vell-os psychic and
  Polaris biotech exceptions).
---

# Escape Velocity: Nova — Universe Canon, Plausibility & Art Direction Skill

This skill is the single source of truth for keeping NovaJS faithful to *Escape Velocity: Nova* (2002, Ambrosia Software / ATMOS): a **grounded, plausible 32nd-century hard-SF future** whose rare supernatural or hyper-tech exceptions (**Vell-os telepathy**, **Polaris bio-engineering**, **Hypergates**, and **deep-space aliens**) obey strict in-universe rules, cultures, and tradeoffs.

> **Hard Repo Rule:** Never commit retail EV Nova files (`Nova Files`, `Plug-ins`, `Nova_Data/`, extracted retail PNGs, or verbatim `dësc`/`STR#` text dumps) into git. All committed knowledge here is original synthesis; visual retail references are extracted strictly to local scratch directories outside the repository when inspecting or prompting art.

## Knowledge Pack (Read Only What Your Task Needs)

1. **[Universe, Timeline & Factions](./references/universe_and_factions.md)** — Sol & the Kane Band, Colonial Council, Federation & Bureau, Vell-os castes (T3→T0), Polaris castes & Nil'kemorya, Auroran Empire & the Five Houses, Rebellion & Wild Geese, Pirates/Guilds, and deep-space aliens (Wraiths, Krypt, Hyperioids).
2. **[Plausible Future & Canonical Space-Magic Rules](./references/realism_and_space_magic.md)** — How EV Nova balances gritty near-hard-SF baseline humanity against canonical Vell-os, Polaris, Hypergate, cloak, and EMP exceptions; economic realism, ship tonnage/mount discipline, and combat doctrine.
3. **[Visual, Sprite & UI Art Direction Bible](./references/art_and_ui_bible.md)** — 2002 Ambrosia/ATMOS visual language (weathered brushed pewter steel, corner patina, `#000000` CRT wells, ruby-glass buttons, top-left sunlit / pitch-black night planets, faction silhouette language, banned modern web/Tailwind/.io patterns) plus the local retail reference extraction recipe.
4. **[PR & Gameplay Canon Review Rubric](./references/canon_review_rubric.md)** — Severity taxonomy (`[CANON-BREAK]`, `[PLAUSIBILITY]`, `[VISUAL-DRIFT]`, `[FLAVOR]`), review checklist, and the ready-to-use system prompt for spawning an independent read-only `ev-nova-canon-reviewer` subagent.

## Workflows

### A. Reviewing a PR, Branch, or Game Mode (e.g. Sol FFA / Conquest)

1. Read [canon_review_rubric.md](./references/canon_review_rubric.md) and the relevant reference docs above.
2. Define (once per session) and invoke a read-only `ev-nova-canon-reviewer` subagent (`define_subagent` with `EnableWriteTools: false` or read-only `research` subagent) pointing it at:
   - All 4 reference docs in `.agents/skills/ev-nova-canon/references/`
   - The target git diff or game-mode files (e.g., `mega_system_hubs.ts`, `mega_system_layout.ts`, `conquest_cargo.ts`, `conquest_config.ts`, `mega_system_plugin.ts`, `availability_core.ts`, display overlays).
3. Require concrete `file:line` citations, severity tags (`[CANON-BREAK]`, `[PLAUSIBILITY]`, `[VISUAL-DRIFT]`, `[FLAVOR]`), and actionable in-universe fixes that preserve fun multiplayer gameplay while eliminating lore contradictions or generic sci-fi/web clutter.

### B. Designing a New Feature, Hub, Ship, Commodity, or UI Element

1. **Ground it in baseline humanity first:** Ask *who built this, what economic/military incentive pays for it, what physical constraint limits it, and what 32nd-century faction controls it?*
2. **Check canonical exceptions:** Never hand out Vell-os telepathy, Polaris bio-organs, or alien weapons arbitrarily—tie them to their real factions, costs, and lore hooks (e.g., Earth Bureau/Conclave for Vell-os, Europa Mu'hari/Nil'kemorya for Polaris, covert Nil'kemorya supply for Rebellion).
3. **Match visual & UI DNA:** Prefer existing retail EV Nova `PICT` dialog frames (`8500–8529`, `7500–7508`, `700–706`, `8000`) or weathered brushed-steel base frames generated from local retail references. Zero Tailwind pills, neon debug tags, or cartoon arcade bars.

### C. Extracting Local Retail Visual References (Never Commit!)

When generating or critiquing sprites/UI on a dev machine with `/Applications/EV Nova` installed, extract visual contact sheets strictly to a scratch folder outside the repo (such as `<appDataDir>/brain/<conversation-id>/scratch/evn_refs/` or `/tmp/evn_refs/`) using `NovaParse` (`subPaths: { novaFiles: 'Nova Files', novaPlugins: 'Nova Plug-ins' }`) bundled with `scripts/packed_png_plugin.mjs`, and pass those sheets directly as visual anchors to image generation or review. Verify `git status --short` has zero extracted retail files before committing.

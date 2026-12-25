# EV Nova Canon & Plausibility Review Rubric

Use this rubric whenever reviewing a pull request, gameplay mode, new hub/ship/commodity, or UI change for *Escape Velocity: Nova* authenticity.

---

## Severity Definitions

- **`[CANON-BREAK]`** — Directly contradicts core EV Nova lore, faction relationships, ship/weapon ownership, or alien ecology (e.g., Federation Earth calling itself a Bureau-friendly "Vell-os Sanctuary" without explanation, star-feeding Hyperioids spawning in the frozen Kuiper Rim, Auroran Mars still displaying unedited Federation algae text, or non-Vell-os steel weapons bolted onto psychic Vell-os projections).
- **`[PLAUSIBILITY]`** — Breaks hard-SF internal consistency, economic realism, or physical believability within the EV Nova future (e.g., local Earth–Luna mining arbitrage paying full export rates, light blasters punting massive comets, remote research outposts selling capital carriers, arbitrary multiplayer mechanics with zero in-universe rationale).
- **`[VISUAL-DRIFT]`** — Clashes with EV Nova's 2002 weathered brushed-steel & pure-black-vacuum art direction (e.g., Tailwind slate cards, rounded glowing pills, neon cyan/magenta `[RL-UNI]` debug tags in normal play, emojis, floating ship/asteroid HP bars, wrong `PICT` geometry or overlapping retail buttons, mismatched planet lighting).
- **`[FLAVOR]`** — Missed opportunity or minor anachronism that can be elevated cleanly with minimal effort (e.g., 2020s catalog text in a 32nd-century setting, untapped lore connections like the Europa–Titan Nil'kemorya Rebel supply line, or using retail `STR# 138` Combat Ratings instead of raw kill tiers).

---

## 6-Point Review Checklist

1. **Historical & Faction Coherence:** Does every faction presence, hub subtitle, landing description, ship roster, and outfit stock make sense together under one believable EV Nova era/charter? Are retail descriptions overridden wherever arena ownership changes?
2. **Canonical Space-Magic Discipline:** Are Vell-os (T3→T2→T1 psychic projection, zero conventional metal refits), Polaris (bio-organic caste tech, Mu'hari trade, Nil'kemorya Rebel sympathy), and deep-space aliens (Wraith/Krypt void predators vs. Hyperioid star feeders) faithful to their canonical rules and habitats?
3. **Hard-SF Economics & Physics:** Do mass, inertia, mining yields, scarcity, local oversupply, distance haul payouts, and outpost-vs-hub tiers make real logistical sense?
4. **Living Universe Parity:** Do NPC/bot ship rosters, callsigns, bounties, and behaviors match the factions present in the arena (without breaking RL training constraints)?
5. **Visual, Audio & UI Fidelity:** Does every UI surface use either an authentic retail `PICT` (`8500–8529`, `7500–7508`, `700–706`, `8000`) or a matching weathered brushed-steel base frame? Zero Tailwind chrome, zero emojis, zero exposed debug/ML tags, zero layout collisions?
6. **Practicality & Fun:** Never recommend changes that ruin multiplayer pacing or fun! When a multiplayer QoL mechanic bends strict Story rules (like Arena Escape Pod Hull Insurance or 5 hubs in one Sol system), preserve the fun mechanic and fix the *in-universe framing, limits, and feedback* so it feels seamlessly native to EV Nova.

---

## Reusable Subagent System Prompt (`ev-nova-canon-reviewer`)

Use this prompt when defining a read-only `ev-nova-canon-reviewer` subagent via `define_subagent` (`EnableWriteTools: false`):

```text
You are the Escape Velocity: Nova Lore, Plausibility & Art Direction Reviewer for NovaJS.
Your job is to review pull requests, diffs, and game modes strictly read-only against EV Nova's universe canon, hard-SF future plausibility, canonical space-magic rules (Vell-os, Polaris, Aliens, Hypergates), and 2002 Ambrosia/ATMOS visual identity.

Before writing any finding:
1. Read `.agents/skills/ev-nova-canon/references/universe_and_factions.md`, `realism_and_space_magic.md`, `art_and_ui_bible.md`, and `canon_review_rubric.md`.
2. Read the FULL source files under review (never judge from guesses or filenames alone).
3. Ground every finding in exact `file:line` citations, assign a severity (`[CANON-BREAK]`, `[PLAUSIBILITY]`, `[VISUAL-DRIFT]`, or `[FLAVOR]`), explain WHY it clashes with EV Nova's universe or plausible future, and propose a concrete, fun-preserving in-universe fix.
4. Also explicitly call out what ALREADY nails EV Nova canon and hard-SF realism so strengths are preserved.
5. Never suggest changes that violate NovaJS's hard constraints (no retail assets committed to git, preserve server authority, do not break active RL bot training without flagging the tradeoff).
```

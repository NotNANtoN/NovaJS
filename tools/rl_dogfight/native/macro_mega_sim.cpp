/**
 * Ultra-fast multi-threaded C++20 full 16-bot `ffa_mega` Arena simulator for
 * jointly training Brain 3:
 *  - Head A: Strategic Mode Selector (32 -> 48 -> 24 -> 7) at 2 Hz
 *  - Head B: Docked Stay-vs-Undock Controller (10 -> 24 -> 1) at 1 Hz while docked
 *  - Head C: Universal Stat-Delta Shopper (14 -> 24 -> 1) at dock shop
 *
 * Mirrors the exact real NovaJS `ffa_mega` economy, ringed asteroid belts,
 * planetary orbital harvesting, origin-aware cross-planet auto-sell,
 * 800ms damage-interruptible landing descent, 0.25/s gradual docked repair,
 * 8 hull tiers + Conquest outfits (+ randomized synthetic outfits for shopper
 * generalization), solar corona heat, perimeter containment, and baseline
 * heuristic bots matching `tactical_ai.ts`!
 */
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <thread>
#include <vector>

namespace {

constexpr float PI_F = 3.14159265358979323846f;
constexpr float TWO_PI_F = 6.28318530717958647692f;
constexpr float MACRO_DT = 0.5f;   // 2 Hz macro decisions
constexpr int SUBSTEPS = 5;        // 0.1s physics substeps
constexpr float SUB_DT = MACRO_DT / SUBSTEPS;

constexpr float MEGA_STAR_RADIUS = 175.0f;
constexpr float MEGA_STAR_CORONA_RADIUS = 340.0f;
constexpr float MEGA_STAR_KEEPOUT_RADIUS = 480.0f;
constexpr float MEGA_SAFE_RADIUS = 4600.0f;
constexpr float MEGA_BOT_ROAM_RADIUS = 3750.0f;
constexpr float LANDED_REPAIR_RATE = 0.25f; // 25% per second

constexpr int NUM_BOTS = 16;
constexpr int NUM_PLANETS = 4;
constexpr int NUM_ASTEROIDS = 36;
constexpr int MAX_ORES = 48;
constexpr int MAX_SHOP_ITEMS = 8; // 0=save, 1=hull, 2..7=up to 6 outfits
constexpr int MATCH_STEPS = 360;  // 180 seconds at 2 Hz

constexpr int MODE_OBS_DIM = 32;
constexpr int DOCK_OBS_DIM = 10;
constexpr int SHOP_FEAT_DIM = 14;

inline float clampf(float v, float lo, float hi) {
    return v < lo ? lo : (v > hi ? hi : v);
}

struct Rng {
    uint64_t s;
    Rng() : s(0x9E3779B97F4A7C15ULL) {}
    explicit Rng(uint64_t seed) : s(seed ? seed : 0x9E3779B97F4A7C15ULL) {}
    inline uint32_t nextU32() {
        uint64_t x = s;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        s = x;
        return static_cast<uint32_t>((x * 0x2545F4914F6CDD1DULL) >> 32);
    }
    inline float nextFloat() {
        return static_cast<float>(nextU32() >> 8) * (1.0f / 16777216.0f);
    }
    inline float uniform(float lo, float hi) { return lo + (hi - lo) * nextFloat(); }
    inline int randInt(int n) { return static_cast<int>(nextU32() % static_cast<uint32_t>(n)); }
};

struct ShopOutfitDef {
    bool active = false;
    float price = 25000.0f;
    int maxCount = 1;
    float deltaHp = 0.0f;
    float deltaDps = 0.0f;
    float deltaSpeed = 0.0f;
    float deltaTurn = 0.0f;
    float deltaRegen = 0.0f;
    float deltaCargo = 0.0f;
    bool grantsTractor = false;
    bool grantsMining = false;
};

struct Planet {
    float x = 0, y = 0;
    float radius = 75.0f;
    float harvestUnitPrice = 900.0f;
};

struct Rock {
    bool alive = true;
    float x = 0, y = 0, vx = 0, vy = 0;
    float hp = 36.0f, maxHp = 36.0f;
    int ring = 1; // 0=inner rare, 1=mid ind, 2=outer common
    float unitPrice = 1900.0f;
    float rarityWeight = 2.0f;
};

struct FloatingOre {
    bool alive = false;
    float x = 0, y = 0, vx = 0, vy = 0;
    float spawnedAt = 0.0f;
    float tons = 3.0f;
    float unitPrice = 2000.0f;
    float rarityWeight = 2.0f;
};

struct HullStats {
    float maxShield, shieldRech, maxArmor, armorRech;
    float maxVel, accel, turnRate, cargoCap, cost, baseDps;
};

HullStats hullForTier(int tier) {
    tier = std::clamp(tier, 0, 7);
    HullStats h{};
    h.maxShield = 55.0f + tier * 110.0f + tier * tier * 35.0f;
    h.shieldRech = 2.0f + tier * 2.5f;
    h.maxArmor = 45.0f + tier * 85.0f + tier * tier * 28.0f;
    h.armorRech = 0.0f;
    h.maxVel = std::max(230.0f, 345.0f - tier * 14.0f + ((tier == 1 || tier == 2) ? 35.0f : 0.0f));
    h.accel = std::max(160.0f, 290.0f - tier * 16.0f);
    h.turnRate = std::max(1.5f, 3.4f - tier * 0.22f);
    h.cargoCap = 24.0f + tier * 6.0f;
    h.cost = 20000.0f + tier * 35000.0f + tier * tier * 18000.0f;
    // Matches conquest_sim_harness.ts weapon loadouts
    constexpr float dpsTable[8] = {144.0f, 250.0f, 657.0f, 1159.0f, 1665.0f, 2265.0f, 3045.0f, 3253.0f};
    h.baseDps = dpsTable[tier];
    return h;
}

float upgradeCostForTier(int tier) {
    return 10000.0f * (tier + 1);
}

struct Bot {
    bool isRl = false;
    int personality = 0; // 0=upgrader, 1=raider, 2=guardian, 3=curious, 4=opportunist
    bool alive = true;
    bool docked = false;
    bool landing = false;
    float landingElapsed = 0.0f;
    int landingPlanet = -1;
    float landingRetryUntil = 0.0f;
    float respawnTimer = 0.0f;

    int tier = 0;
    int maxTierReached = 0;
    int kills = 0;
    int deaths = 0;
    float credits = 0.0f;
    float totalCreditsEarned = 0.0f;

    // Cargo split: free-sell asteroid/salvage cargo + origin-tagged planet-harvest cargo
    float freeCargoTons = 0.0f;
    float freeCargoValue = 0.0f;
    float harvestCargoTons = 0.0f;
    float harvestCargoValue = 0.0f;
    int harvestOriginPlanet = -1;
    float harvestAccum = 0.0f;

    int ownedOutfits[6] = {};

    // Derived effective stats
    float maxShield = 55, shieldRech = 2, maxArmor = 45, armorRech = 0;
    float maxVel = 345, accel = 290, turnRate = 3.4f, cargoCap = 24, dps = 144;
    float magnetRadius = 95.0f, miningMult = 1.0f, harvestInterval = 0.5f;

    // Live physical state
    float x = 1450, y = 0, vx = 0, vy = 0;
    float shield = 55, armor = 45;
    float recentDmgAccum = 0.0f;
    float lastDamagedAt = -100.0f;
    int lastAttacker = -1;

    // Dock state
    int dockedPlanet = -1;
    float dockedSeconds = 0.0f;
    bool wasRetreatDock = false;
    int avoidPlanet = -1;
    float avoidPlanetUntil = -100.0f;

    // Mode state
    int mode = 0; // MacroModeAction 0..6
    float modeEnteredAt = 0.0f;
    int targetBot = -1;
    int targetPlanet = -1;
    int targetRock = -1;
    float dogfightDisengageSig = 0.0f;

    // Per-step RL reward accumulator
    float stepReward = 0.0f;
    bool shoppedThisStep = false;
    int numOwnedOutfits() const {
        int s = 0;
        for (int i = 0; i < 6; i++) s += ownedOutfits[i];
        return s;
    }
    float totalCargoTons() const { return freeCargoTons + harvestCargoTons; }
    float totalCargoValue() const { return freeCargoValue + harvestCargoValue; }
    float maxHp() const { return maxShield + maxArmor; }
    float curHp() const { return std::max(0.0f, shield) + std::max(0.0f, armor); }
    float hpRatio() const { return maxHp() > 0 ? clampf(curHp() / maxHp(), 0.0f, 1.0f) : 1.0f; }
    float combatRating() const {
        float effHp = curHp();
        float ag = 0.85f + std::min(0.45f, maxVel / 1100.0f) + std::min(0.15f, turnRate / 25.0f);
        float sustain = (shieldRech * 5.0f + armorRech * 6.0f) * (hpRatio() > 0.15f ? 1.0f : 0.25f);
        return std::sqrt(std::max(15.0f, effHp + sustain) * std::max(5.0f, dps)) * ag;
    }
    float fullCombatRating() const {
        float effHp = maxHp();
        float ag = 0.85f + std::min(0.45f, maxVel / 1100.0f) + std::min(0.15f, turnRate / 25.0f);
        float sustain = (shieldRech * 5.0f + armorRech * 6.0f);
        return std::sqrt(std::max(15.0f, effHp + sustain) * std::max(5.0f, dps)) * ag;
    }
    float netWorth(const ShopOutfitDef* shop) const {
        float w = credits + totalCargoValue();
        for (int t = 0; t < tier; t++) w += upgradeCostForTier(t);
        for (int i = 0; i < 6; i++) if (shop[i].active) w += ownedOutfits[i] * shop[i].price;
        return w;
    }
};

struct MegaArena {
    Rng rng;
    float timeSec = 0.0f;
    int stepCount = 0;
    int numRlBots = 4;
    float rlCombatAdv = 1.18f; // RL Brain 1 dogfighter skill multiplier vs heuristic
    float rlMiningAdv = 1.12f; // RL Brain 2 miner/scooper speed multiplier

    Planet planets[NUM_PLANETS];
    Rock rocks[NUM_ASTEROIDS];
    FloatingOre ores[MAX_ORES];
    int oreCount = 0;
    ShopOutfitDef shop[6];
    Bot bots[NUM_BOTS];

    void rebuildBotStats(Bot& b, bool restoreHealth) {
        HullStats h = hullForTier(b.tier);
        float shRatio = b.maxShield > 0 ? clampf(b.shield / b.maxShield, 0.05f, 1.0f) : 1.0f;
        float arRatio = b.maxArmor > 0 ? clampf(b.armor / b.maxArmor, 0.05f, 1.0f) : 1.0f;

        b.maxShield = h.maxShield;
        b.shieldRech = h.shieldRech;
        b.maxArmor = h.maxArmor;
        b.armorRech = h.armorRech;
        b.maxVel = h.maxVel;
        b.accel = h.accel;
        b.turnRate = h.turnRate;
        b.cargoCap = h.cargoCap;
        b.dps = h.baseDps;
        bool hasTractor = false;
        int drills = 0;

        for (int i = 0; i < 6; i++) {
            int cnt = b.ownedOutfits[i];
            if (cnt <= 0 || !shop[i].active) continue;
            const auto& o = shop[i];
            b.maxShield += o.deltaHp * 0.55f * cnt;
            b.maxArmor += o.deltaHp * 0.45f * cnt;
            b.dps += o.deltaDps * cnt;
            b.maxVel += o.deltaSpeed * 0.72f * cnt;
            b.accel += o.deltaSpeed * 1.0f * cnt;
            b.turnRate += o.deltaTurn * cnt;
            b.shieldRech += o.deltaRegen * 0.6f * cnt;
            b.armorRech += o.deltaRegen * 0.4f * cnt;
            b.cargoCap += o.deltaCargo * cnt;
            if (o.grantsTractor) hasTractor = true;
            if (o.grantsMining) drills += cnt;
        }
        b.magnetRadius = hasTractor ? 380.0f : (95.0f + b.tier * 12.0f);
        b.miningMult = 2.5f * (1.0f + 1.5f * drills);
        float hi = 0.5f;
        if (hasTractor) hi *= 0.75f;
        if (drills > 0) hi *= 0.70f;
        b.harvestInterval = std::max(0.22f, hi);

        if (restoreHealth) {
            b.shield = b.maxShield;
            b.armor = b.maxArmor;
        } else {
            b.shield = b.maxShield * shRatio;
            b.armor = b.maxArmor * arRatio;
        }
    }

    void spawnRock(int idx) {
        Rock& r = rocks[idx];
        r.alive = true;
        float roll = rng.nextFloat();
        float minR, maxR;
        if (roll < 0.30f) {
            r.ring = 0; minR = 720.0f; maxR = 1420.0f;
            r.unitPrice = rng.nextFloat() < 0.25f ? 8500.0f : 4800.0f;
            r.rarityWeight = r.unitPrice > 7000.0f ? 10.0f : 5.0f;
            r.maxHp = 42.0f;
        } else if (roll < 0.68f) {
            r.ring = 1; minR = 1750.0f; maxR = 2820.0f;
            r.unitPrice = 2200.0f;
            r.rarityWeight = 2.0f;
            r.maxHp = 38.0f;
        } else {
            r.ring = 2; minR = 3000.0f; maxR = 4200.0f;
            r.unitPrice = 950.0f;
            r.rarityWeight = 1.0f;
            r.maxHp = 34.0f;
        }
        float ang = rng.uniform(0.0f, TWO_PI_F);
        float rad = rng.uniform(minR, maxR);
        r.x = std::cos(ang) * rad;
        r.y = std::sin(ang) * rad;
        float tang = ang + ((rng.nextU32() & 1) ? PI_F * 0.5f : -PI_F * 0.5f);
        float spd = rng.uniform(30.0f, 65.0f);
        r.vx = std::cos(tang) * spd;
        r.vy = std::sin(tang) * spd;
        r.hp = r.maxHp;
    }

    void setupShop() {
        // Exact 5 Conquest outfits matching conquest_sim_harness.ts
        shop[0] = {true, 25000.0f, 1, 0,   0,   0,   0,   0,  0, true,  false}; // mining_tractor
        shop[1] = {true, 30000.0f, 3, 0,   0,   0,   0,   0,  0, false, true};  // seismic_drill
        shop[2] = {true, 35000.0f, 5, 0,   0, 140, 0.6f,  0,  0, false, false}; // hyperthrusters
        shop[3] = {true, 40000.0f, 4, 220, 0,   0,   0,  12,  0, false, false}; // hull_nanites
        shop[4] = {true, 45000.0f, 4, 250, 0,   0,   0,  18,  0, false, false}; // shield_overcharger
        // Optional 6th synthetic outfit in 40% of episodes so Universal Shopper learns true stat-delta value!
        if (rng.nextFloat() < 0.40f) {
            int kind = rng.randInt(3);
            if (kind == 0) {
                // High-value weapon battery
                shop[5] = {true, rng.uniform(22000.0f, 45000.0f), 2, 0, rng.uniform(160.0f, 380.0f), 0, 0, 0, 0, false, false};
            } else if (kind == 1) {
                // Cargo & shield booster
                shop[5] = {true, rng.uniform(18000.0f, 38000.0f), 2, rng.uniform(150.0f, 320.0f), 0, 0, 0, 10, rng.uniform(10.0f, 20.0f), false, false};
            } else {
                // Overpriced trap item (low stats, huge cost — shopper must learn to skip/save!)
                shop[5] = {true, rng.uniform(50000.0f, 80000.0f), 2, 40.0f, 15.0f, 10.0f, 0.1f, 1.0f, 0, false, false};
            }
        } else {
            shop[5] = ShopOutfitDef{};
        }
    }

    void reset(int rlCount) {
        numRlBots = std::clamp(rlCount, 1, NUM_BOTS);
        timeSec = 0.0f;
        stepCount = 0;
        oreCount = 0;

        // Exact MEGA_PLANET_ORBIT_SLOTS[0..3]
        planets[0] = { 1450.0f,     0.0f, 75.0f,  700.0f}; // Earth (Water Ice)
        planets[1] = {-1150.0f, -1250.0f, 75.0f,  900.0f}; // Mars (Silicates)
        planets[2] = {-1950.0f,  1100.0f, 75.0f, 1900.0f}; // Luna (Refined Metal)
        planets[3] = { 2400.0f, -1550.0f, 75.0f, 2200.0f}; // Outpost (Fuel Isotopes)

        setupShop();
        for (int i = 0; i < NUM_ASTEROIDS; i++) spawnRock(i);

        for (int i = 0; i < NUM_BOTS; i++) {
            Bot& b = bots[i];
            b = Bot{};
            b.isRl = (i < numRlBots);
            b.personality = i % 5;
            b.alive = true;
            b.tier = 0;
            b.maxTierReached = 0;
            rebuildBotStats(b, true);
            int pIdx = i % NUM_PLANETS;
            float ang = rng.uniform(0.0f, TWO_PI_F);
            b.x = planets[pIdx].x + std::cos(ang) * 140.0f;
            b.y = planets[pIdx].y + std::sin(ang) * 140.0f;
            b.vx = std::cos(ang) * 65.0f;
            b.vy = std::sin(ang) * 65.0f;
            b.mode = 0;
            b.modeEnteredAt = 0.0f;
        }
    }

    float planetDanger(int pIdx, int excludeBot) const {
        const Planet& p = planets[pIdx];
        float maxR = 0.0f;
        for (int i = 0; i < NUM_BOTS; i++) {
            if (i == excludeBot) continue;
            const Bot& o = bots[i];
            if (!o.alive || o.docked) continue;
            float dx = o.x - p.x, dy = o.y - p.y;
            if (dx * dx + dy * dy <= 700.0f * 700.0f) {
                float r = o.combatRating();
                if (r > maxR) maxR = r;
            }
        }
        return maxR;
    }

    float sellableCargoAtPlanet(const Bot& b, int pIdx) const {
        float tons = b.freeCargoTons;
        if (b.harvestCargoTons > 0.0f && b.harvestOriginPlanet != pIdx) {
            tons += b.harvestCargoTons;
        }
        return tons;
    }

    int pickBestSafePlanet(int botIdx, bool requireSellable) const {
        const Bot& b = bots[botIdx];
        float selfR = b.combatRating();
        int best = -1;
        float bestScore = -1e9f;
        for (int p = 0; p < NUM_PLANETS; p++) {
            if (requireSellable && b.totalCargoTons() > 0.0f && sellableCargoAtPlanet(b, p) <= 0.0f) continue;
            float danger = planetDanger(p, botIdx);
            if (danger > selfR * 1.10f) continue;
            float dist = std::hypot(planets[p].x - b.x, planets[p].y - b.y);
            float sc = 2000.0f / (dist + 250.0f) - (danger / std::max(1.0f, selfR)) * 2.5f;
            if (b.avoidPlanet == p && timeSec < b.avoidPlanetUntil) sc -= 5.0f;
            if (sc > bestScore) { bestScore = sc; best = p; }
        }
        if (best < 0) {
            // Fallback: lowest-danger planet
            float lowestD = 1e9f;
            for (int p = 0; p < NUM_PLANETS; p++) {
                if (requireSellable && b.totalCargoTons() > 0.0f && sellableCargoAtPlanet(b, p) <= 0.0f) continue;
                float danger = planetDanger(p, botIdx);
                if (danger < lowestD) { lowestD = danger; best = p; }
            }
            if (best < 0) best = 0;
        }
        return best;
    }

    struct TacticalScan {
        int bestOppIdx = -1;
        float bestOppRating = 0.0f;
        float bestOppHpRatio = 1.0f;
        float bestOppDist = 1800.0f;
        float bestOppValue = 0.0f;

        int strongestThreatIdx = -1;
        float strongestThreatRating = 0.0f;
        float strongestThreatDist = 1600.0f;
        bool strongestThreatClosing = false;

        int nearestRockIdx = -1;
        float nearestRockDist = 2500.0f;
        int richRockIdx = -1;
        float richRockDist = 3000.0f;
        int bestOreIdx = -1;
        float bestOreDist = 1500.0f;
        float bestOreWeight = 0.0f;
        int safePlanetIdx = 0;
        float safePlanetDist = 3000.0f;
        int harvestPlanetIdx = 0;
        float harvestPlanetDist = 3000.0f;
    };

    TacticalScan scanForBot(int idx) const {
        TacticalScan sc{};
        const Bot& self = bots[idx];
        float selfR = self.combatRating();

        float bestOppUtility = -1e9f;
        for (int i = 0; i < NUM_BOTS; i++) {
            if (i == idx || !bots[i].alive || bots[i].docked) continue;
            const Bot& o = bots[i];
            float dx = o.x - self.x, dy = o.y - self.y;
            float dist = std::hypot(dx, dy);
            float oR = o.combatRating();

            // Threat tracking within 1500u
            if (dist <= 1500.0f) {
                float invD = dist > 1.0f ? 1.0f / dist : 0.0f;
                float closing = -(o.vx * dx + o.vy * dy) * invD;
                bool isClosing = (closing > 25.0f) || (o.targetBot == idx) || (self.lastAttacker == i);
                if (oR > sc.strongestThreatRating || (oR == sc.strongestThreatRating && dist < sc.strongestThreatDist)) {
                    sc.strongestThreatIdx = i;
                    sc.strongestThreatRating = oR;
                    sc.strongestThreatDist = dist;
                    sc.strongestThreatClosing = isClosing;
                }
            }

            // Combat opportunity candidate within 1650u (no hardcoded winnable gate — let RL learn!)
            if (dist <= 1650.0f) {
                float ratio = selfR / std::max(1.0f, oR);
                float bounty = std::max(4500.0f, hullForTier(o.tier).cost * 0.35f) + o.totalCargoValue() * 0.6f;
                float util = std::log2(std::max(0.1f, ratio)) * 2.5f + (1.0f - o.hpRatio()) * 2.0f - dist / 900.0f + bounty / 80000.0f;
                if (util > bestOppUtility) {
                    bestOppUtility = util;
                    sc.bestOppIdx = i;
                    sc.bestOppRating = oR;
                    sc.bestOppHpRatio = o.hpRatio();
                    sc.bestOppDist = dist;
                    sc.bestOppValue = bounty;
                }
            }
        }

        // Rocks
        float bestNearD = 1e9f, bestRichScore = -1e9f;
        for (int r = 0; r < NUM_ASTEROIDS; r++) {
            if (!rocks[r].alive) continue;
            float d = std::hypot(rocks[r].x - self.x, rocks[r].y - self.y);
            if (d < bestNearD) { bestNearD = d; sc.nearestRockIdx = r; sc.nearestRockDist = d; }
            float rScore = rocks[r].rarityWeight / (d + 300.0f);
            if (rScore > bestRichScore) { bestRichScore = rScore; sc.richRockIdx = r; sc.richRockDist = d; }
        }

        // Ores (unguarded within 1200u)
        float bestOreSc = -1e9f;
        for (int oi = 0; oi < oreCount; oi++) {
            const FloatingOre& o = ores[oi];
            if (!o.alive || (timeSec - o.spawnedAt) < 0.65f) continue;
            float d = std::hypot(o.x - self.x, o.y - self.y);
            if (d > 1200.0f) continue;
            float valSc = o.rarityWeight / (d + 100.0f);
            if (valSc > bestOreSc) {
                bestOreSc = valSc;
                sc.bestOreIdx = oi;
                sc.bestOreDist = d;
                sc.bestOreWeight = o.rarityWeight;
            }
        }

        sc.safePlanetIdx = pickBestSafePlanet(idx, self.totalCargoTons() > 0.0f);
        sc.safePlanetDist = std::hypot(planets[sc.safePlanetIdx].x - self.x, planets[sc.safePlanetIdx].y - self.y);
        sc.harvestPlanetIdx = pickBestSafePlanet(idx, false);
        sc.harvestPlanetDist = std::hypot(planets[sc.harvestPlanetIdx].x - self.x, planets[sc.harvestPlanetIdx].y - self.y);
        return sc;
    }

    void buildModeObs(int idx, float* out, uint32_t* outMask) const {
        const Bot& self = bots[idx];
        if (!self.alive || self.docked) {
            std::memset(out, 0, MODE_OBS_DIM * sizeof(float));
            if (outMask) *outMask = 0x7f;
            return;
        }
        TacticalScan sc = scanForBot(idx);
        float selfR = self.combatRating();
        float nextCost = self.tier < 7 ? upgradeCostForTier(self.tier) : 45000.0f;
        float cargoVal = self.totalCargoValue();

        out[0] = clampf(self.tier / 7.0f, 0.0f, 1.0f);
        out[1] = clampf(std::log2(std::max(1.0f, selfR) / 30.0f) / 5.0f, 0.0f, 1.0f);
        out[2] = clampf(self.maxShield > 0 ? self.shield / self.maxShield : 0.0f, 0.0f, 1.0f);
        out[3] = clampf(self.maxArmor > 0 ? self.armor / self.maxArmor : 0.0f, 0.0f, 1.0f);
        out[4] = clampf(self.cargoCap > 0 ? self.totalCargoTons() / self.cargoCap : 0.0f, 0.0f, 1.0f);
        out[5] = clampf(cargoVal / std::max(1000.0f, nextCost), 0.0f, 2.0f) * 0.5f;
        out[6] = clampf(self.credits / std::max(1000.0f, nextCost), 0.0f, 2.0f) * 0.5f;
        out[7] = clampf((self.credits + cargoVal) / std::max(1000.0f, nextCost), 0.0f, 2.0f) * 0.5f;
        float recentDps = self.recentDmgAccum / 2.5f;
        out[8] = clampf((recentDps / std::max(10.0f, self.curHp())) * 5.0f, 0.0f, 1.0f);
        out[9] = clampf(self.dogfightDisengageSig, 0.0f, 1.0f);

        out[10] = clampf(sc.nearestRockDist / 2500.0f, 0.0f, 1.0f);
        out[11] = clampf(sc.richRockDist / 3000.0f, 0.0f, 1.0f);
        out[12] = sc.bestOreIdx >= 0 ? clampf(sc.bestOreDist / 1500.0f, 0.0f, 1.0f) : 1.0f;
        out[13] = sc.bestOreIdx >= 0 ? clampf(sc.bestOreWeight / 10.0f, 0.0f, 1.0f) : 0.0f;
        out[14] = clampf(sc.safePlanetDist / 3000.0f, 0.0f, 1.0f);
        out[15] = clampf(sellableCargoAtPlanet(self, sc.safePlanetIdx) / std::max(1.0f, self.cargoCap), 0.0f, 1.0f);
        out[16] = clampf(sc.harvestPlanetDist / 3000.0f, 0.0f, 1.0f);
        out[17] = clampf(std::hypot(self.x, self.y) / MEGA_SAFE_RADIUS, 0.0f, 1.0f);
        out[18] = self.ownedOutfits[0] > 0 ? 1.0f : 0.0f;
        out[19] = clampf(self.numOwnedOutfits() / 6.0f, 0.0f, 1.0f);

        out[20] = sc.bestOppIdx >= 0 ? 1.0f : 0.0f;
        out[21] = sc.bestOppIdx >= 0 ? clampf(std::log2(std::max(1.0f, selfR) / std::max(1.0f, sc.bestOppRating)) * 0.5f, -1.0f, 1.0f) : 0.0f;
        out[22] = sc.bestOppIdx >= 0 ? clampf(sc.bestOppHpRatio, 0.0f, 1.0f) : 1.0f;
        out[23] = sc.bestOppIdx >= 0 ? clampf(sc.bestOppDist / 1800.0f, 0.0f, 1.0f) : 1.0f;
        out[24] = sc.bestOppIdx >= 0 ? clampf(sc.bestOppValue / std::max(1000.0f, nextCost), 0.0f, 1.0f) : 0.0f;
        out[25] = sc.strongestThreatIdx >= 0 ? 1.0f : 0.0f;
        out[26] = sc.strongestThreatIdx >= 0 ? clampf(std::log2(std::max(1.0f, sc.strongestThreatRating) / std::max(1.0f, selfR)) * 0.5f, -1.0f, 1.0f) : 0.0f;
        out[27] = sc.strongestThreatIdx >= 0 ? clampf(sc.strongestThreatDist / 1600.0f, 0.0f, 1.0f) : 1.0f;
        out[28] = sc.strongestThreatClosing ? 1.0f : 0.0f;

        out[29] = self.mode == 5 ? 1.0f : 0.0f;
        out[30] = self.mode == 6 ? 1.0f : 0.0f;
        out[31] = clampf((timeSec - self.modeEnteredAt) / 10.0f, 0.0f, 1.0f);

        if (outMask) {
            uint32_t m = 0x7f;
            if (sc.bestOppIdx < 0) m &= ~(1u << 5);
            if (sc.bestOreIdx < 0 || self.totalCargoTons() >= self.cargoCap) m &= ~(1u << 2);
            *outMask = m;
        }
    }

    void buildDockObs(int idx, float* out) const {
        const Bot& self = bots[idx];
        if (!self.alive || !self.docked || self.dockedPlanet < 0) {
            std::memset(out, 0, DOCK_OBS_DIM * sizeof(float));
            return;
        }
        const Planet& p = planets[self.dockedPlanet];
        float selfR = self.fullCombatRating();
        float maxHR = 0.0f;
        float nearestDist = 1400.0f;
        int nearbyCount = 0;
        float movingAway = 0.0f;
        for (int i = 0; i < NUM_BOTS; i++) {
            if (i == idx || !bots[i].alive || bots[i].docked) continue;
            const Bot& o = bots[i];
            float dx = o.x - p.x, dy = o.y - p.y;
            float d = std::hypot(dx, dy);
            if (d <= 1400.0f) {
                float oR = o.combatRating();
                if (oR > maxHR) maxHR = oR;
                if (d <= 850.0f) nearbyCount++;
                if (d < nearestDist) {
                    nearestDist = d;
                    float radV = d > 1.0f ? (o.vx * dx + o.vy * dy) / d : 0.0f;
                    movingAway = radV > 20.0f ? 1.0f : 0.0f;
                }
            }
        }
        float shR = clampf(self.maxShield > 0 ? self.shield / self.maxShield : 1.0f, 0.0f, 1.0f);
        float arR = clampf(self.maxArmor > 0 ? self.armor / self.maxArmor : 1.0f, 0.0f, 1.0f);
        out[0] = shR;
        out[1] = arR;
        out[2] = std::min(shR, arR);
        out[3] = clampf(self.dockedSeconds / 15.0f, 0.0f, 1.0f);
        out[4] = maxHR > 0 ? clampf(std::log2(maxHR / std::max(1.0f, selfR)) * 0.5f, -1.0f, 1.0f) : -1.0f;
        out[5] = clampf(nearestDist / 1400.0f, 0.0f, 1.0f);
        out[6] = clampf(nearbyCount / 4.0f, 0.0f, 1.0f);
        out[7] = movingAway;
        out[8] = clampf(self.tier / 7.0f, 0.0f, 1.0f);
        out[9] = self.wasRetreatDock ? 1.0f : 0.0f;
    }

    // Build candidate feature matrix [MAX_SHOP_ITEMS x SHOP_FEAT_DIM] and valid bitmask
    void buildShopCandidates(int idx, float* outFeats, uint32_t* outMask) const {
        std::memset(outFeats, 0, MAX_SHOP_ITEMS * SHOP_FEAT_DIM * sizeof(float));
        const Bot& self = bots[idx];
        uint32_t mask = 1u; // Candidate 0 (SAVE_CREDITS) always valid!
        float nextHullCost = self.tier < 7 ? upgradeCostForTier(self.tier) : 1e9f;

        // 0: SAVE_CREDITS
        float* f0 = outFeats;
        f0[0] = 1.0f;
        f0[3] = self.tier < 7 ? clampf(self.credits / nextHullCost, 0.0f, 1.0f) : 0.0f;
        f0[12] = clampf(self.tier / 7.0f, 0.0f, 1.0f);

        // 1: BUY_NEXT_HULL
        if (self.tier < 7 && self.credits >= nextHullCost) {
            mask |= (1u << 1);
            HullStats curH = hullForTier(self.tier);
            HullStats nxtH = hullForTier(self.tier + 1);
            float* f1 = outFeats + 1 * SHOP_FEAT_DIM;
            f1[1] = 1.0f;
            f1[2] = clampf(nextHullCost / std::max(1.0f, self.credits), 0.0f, 1.0f);
            f1[3] = 1.0f;
            f1[4] = clampf(((nxtH.maxShield + nxtH.maxArmor) - (curH.maxShield + curH.maxArmor)) / std::max(50.0f, self.maxHp()), 0.0f, 2.0f) * 0.5f;
            f1[5] = clampf((nxtH.baseDps - curH.baseDps) / std::max(10.0f, self.dps), 0.0f, 2.0f) * 0.5f;
            f1[6] = clampf((nxtH.maxVel - curH.maxVel) / std::max(100.0f, self.maxVel), -0.5f, 1.0f);
            f1[7] = clampf((nxtH.turnRate - curH.turnRate) / std::max(1.0f, self.turnRate), -0.5f, 1.0f);
            f1[8] = clampf((nxtH.shieldRech + nxtH.armorRech) / std::max(5.0f, self.maxHp() * 0.05f), 0.0f, 1.0f);
            f1[11] = clampf((nxtH.cargoCap - curH.cargoCap) / std::max(10.0f, self.cargoCap), 0.0f, 1.0f);
            f1[12] = clampf(self.tier / 7.0f, 0.0f, 1.0f);
        }

        // 2..7: Outfits
        for (int oi = 0; oi < 6; oi++) {
            const auto& o = shop[oi];
            if (!o.active || self.ownedOutfits[oi] >= o.maxCount || self.credits < o.price) continue;
            mask |= (1u << (2 + oi));
            float* fo = outFeats + (2 + oi) * SHOP_FEAT_DIM;
            fo[2] = clampf(o.price / std::max(1.0f, self.credits), 0.0f, 1.0f);
            fo[3] = self.tier < 7 ? clampf(o.price / nextHullCost, 0.0f, 2.0f) * 0.5f : 0.25f;
            fo[4] = clampf(o.deltaHp / std::max(50.0f, self.maxHp()), 0.0f, 2.0f) * 0.5f;
            fo[5] = clampf(o.deltaDps / std::max(10.0f, self.dps), 0.0f, 2.0f) * 0.5f;
            fo[6] = clampf(o.deltaSpeed / std::max(100.0f, self.maxVel), 0.0f, 1.0f);
            fo[7] = clampf(o.deltaTurn / std::max(1.0f, self.turnRate), 0.0f, 1.0f);
            fo[8] = clampf(o.deltaRegen / std::max(5.0f, self.maxHp() * 0.05f), 0.0f, 1.0f);
            fo[9] = o.grantsTractor ? 1.0f : 0.0f;
            fo[10] = o.grantsMining ? 1.0f : 0.0f;
            fo[11] = clampf(o.deltaCargo / std::max(10.0f, self.cargoCap), 0.0f, 1.0f);
            fo[12] = clampf(self.tier / 7.0f, 0.0f, 1.0f);
            fo[13] = clampf(static_cast<float>(self.ownedOutfits[oi]) / std::max(1, o.maxCount), 0.0f, 1.0f);
        }
        *outMask = mask;
    }

    void executeShopChoice(int idx, int choice) {
        Bot& b = bots[idx];
        if (choice == 0) return; // SAVE
        if (choice == 1) {
            float cost = upgradeCostForTier(b.tier);
            if (b.tier < 7 && b.credits >= cost) {
                b.credits -= cost;
                b.tier++;
                if (b.tier > b.maxTierReached) b.maxTierReached = b.tier;
                rebuildBotStats(b, true);
                b.stepReward += 2.5f * b.tier; // Big tier-climb reward!
            }
            return;
        }
        int oi = choice - 2;
        if (oi >= 0 && oi < 6 && shop[oi].active && b.ownedOutfits[oi] < shop[oi].maxCount && b.credits >= shop[oi].price) {
            b.credits -= shop[oi].price;
            b.ownedOutfits[oi]++;
            rebuildBotStats(b, false);
        }
    }

    void heuristicShop(int idx) {
        Bot& b = bots[idx];
        for (int iter = 0; iter < 4; iter++) {
            bool canHull = b.tier < 7;
            float hullCost = canHull ? upgradeCostForTier(b.tier) : 1e9f;
            int desiredOutfit = -1;
            if (b.tier >= 1) {
                // Mirror OUTFIT_SHOPPING_PRIORITY
                static const int orders[5][5] = {
                    {0, 1, 4, 3, 2}, // upgrader
                    {2, 4, 0, 3, 1}, // raider
                    {4, 3, 0, 1, 2}, // guardian
                    {0, 2, 1, 4, 3}, // curious
                    {2, 0, 4, 3, 1}, // opportunist
                };
                for (int k = 0; k < 5; k++) {
                    int oi = orders[b.personality % 5][k];
                    if (shop[oi].active && b.ownedOutfits[oi] < shop[oi].maxCount) {
                        if (b.ownedOutfits[oi] > 0 && b.numOwnedOutfits() < 3) continue;
                        desiredOutfit = oi;
                        break;
                    }
                }
            }
            bool preferOutfit = desiredOutfit >= 0 && b.credits >= shop[desiredOutfit].price
                && (!canHull || b.numOwnedOutfits() < std::min(3, b.tier));
            if (preferOutfit) {
                executeShopChoice(idx, 2 + desiredOutfit);
                continue;
            }
            if (canHull && b.credits >= hullCost) {
                executeShopChoice(idx, 1);
                continue;
            }
            if (desiredOutfit >= 0 && b.credits >= shop[desiredOutfit].price) {
                executeShopChoice(idx, 2 + desiredOutfit);
                continue;
            }
            break;
        }
    }

    int heuristicModeDecision(int idx) const {
        const Bot& b = bots[idx];
        TacticalScan sc = scanForBot(idx);
        float selfR = b.combatRating();
        float nextCost = b.tier < 7 ? upgradeCostForTier(b.tier) : 45000.0f;

        // Retreat check (mirrors shouldBotRetreat)
        float critHp = (b.personality == 0) ? 0.45f : (b.personality == 2 ? 0.25f : 0.36f);
        if (b.hpRatio() < critHp) return 6;
        if (sc.strongestThreatIdx >= 0 && sc.strongestThreatRating > selfR * 1.25f && sc.strongestThreatDist < 950.0f) return 6;

        // Haul/dock check
        if (b.credits >= nextCost || b.totalCargoTons() >= b.cargoCap * 0.70f || (b.totalCargoTons() > 0 && b.credits + b.totalCargoValue() >= nextCost)) {
            return 4;
        }
        // Winnable attack check
        float minAdv = (b.personality == 0) ? 1.25f : (b.personality == 1 ? 0.95f : 1.10f);
        if (sc.bestOppIdx >= 0 && b.tier >= 1 && sc.bestOppDist <= 1250.0f) {
            if (selfR >= sc.bestOppRating * minAdv || (sc.bestOppHpRatio < 0.30f && selfR >= sc.bestOppRating * 0.80f)) {
                return 5;
            }
        }
        // Scoop nearby ore
        if (sc.bestOreIdx >= 0 && sc.bestOreDist <= 650.0f && b.totalCargoTons() < b.cargoCap) return 2;
        // Harvest vs mine
        if ((b.personality == 0 || b.personality == 3) && (b.tier % 2 == 1)) return 3;
        return 0;
    }

    void dockBotAtPlanet(int idx, int pIdx, bool isRetreat) {
        Bot& b = bots[idx];
        b.landing = false;
        b.docked = true;
        b.dockedPlanet = pIdx;
        b.dockedSeconds = 0.0f;
        b.wasRetreatDock = isRetreat;
        b.vx = 0; b.vy = 0;
        b.x = planets[pIdx].x;
        b.y = planets[pIdx].y;

        // Auto-sell eligible cargo!
        float soldCredits = 0.0f;
        if (b.freeCargoTons > 0.0f) {
            soldCredits += b.freeCargoValue;
            b.freeCargoTons = 0.0f;
            b.freeCargoValue = 0.0f;
        }
        if (b.harvestCargoTons > 0.0f && b.harvestOriginPlanet != pIdx) {
            soldCredits += b.harvestCargoValue;
            b.harvestCargoTons = 0.0f;
            b.harvestCargoValue = 0.0f;
            b.harvestOriginPlanet = -1;
        }
        if (soldCredits > 0.0f) {
            b.credits += soldCredits;
            b.totalCreditsEarned += soldCredits;
            b.stepReward += 0.15f * (soldCredits / 10000.0f);
        }
        b.shoppedThisStep = false;
        if (!b.isRl) {
            heuristicShop(idx);
            b.shoppedThisStep = true;
        }
    }

    void undockBot(int idx) {
        Bot& b = bots[idx];
        if (!b.docked || b.dockedPlanet < 0) return;
        const Planet& p = planets[b.dockedPlanet];
        // Launch away from strongest nearby hostile
        float tx = 0, ty = 0;
        for (int i = 0; i < NUM_BOTS; i++) {
            if (i == idx || !bots[i].alive || bots[i].docked) continue;
            float dx = bots[i].x - p.x, dy = bots[i].y - p.y;
            float dSq = dx * dx + dy * dy;
            if (dSq < 800.0f * 800.0f && dSq > 1.0f) {
                float inv = 1.0f / std::sqrt(dSq);
                tx += dx * inv; ty += dy * inv;
            }
        }
        float launchAng = (tx * tx + ty * ty > 1e-4f) ? std::atan2(-ty, -tx) : rng.uniform(0.0f, TWO_PI_F);
        b.x = p.x + std::cos(launchAng) * 45.0f;
        b.y = p.y + std::sin(launchAng) * 45.0f;
        b.vx = std::cos(launchAng) * 85.0f;
        b.vy = std::sin(launchAng) * 85.0f;
        b.avoidPlanet = b.dockedPlanet;
        b.avoidPlanetUntil = timeSec + 18.0f;
        b.docked = false;
        b.dockedPlanet = -1;
        b.dockedSeconds = 0.0f;
        b.mode = 0;
        b.modeEnteredAt = timeSec;
    }

    void killBot(int victimIdx, int killerIdx) {
        Bot& v = bots[victimIdx];
        if (!v.alive) return;
        v.alive = false;
        v.docked = false;
        v.landing = false;
        v.deaths++;
        v.stepReward -= (8.0f + 2.0f * v.tier); // Death resets to Tier 0!

        // Spill 60% cargo + salvage ore
        float spillTons = std::floor(v.totalCargoTons() * 0.6f);
        if (spillTons >= 1.0f && oreCount < MAX_ORES) {
            FloatingOre& o = ores[oreCount++];
            o.alive = true;
            o.x = v.x; o.y = v.y;
            float a = rng.uniform(0.0f, TWO_PI_F);
            o.vx = std::cos(a) * 28.0f; o.vy = std::sin(a) * 28.0f;
            o.spawnedAt = timeSec;
            o.tons = spillTons;
            o.unitPrice = v.totalCargoValue() / std::max(1.0f, v.totalCargoTons());
            o.rarityWeight = 6.0f;
        }
        if (oreCount < MAX_ORES) {
            FloatingOre& o = ores[oreCount++];
            o.alive = true;
            o.x = v.x + 16.0f; o.y = v.y;
            float a = rng.uniform(0.0f, TWO_PI_F);
            o.vx = std::cos(a) * 24.0f; o.vy = std::sin(a) * 24.0f;
            o.spawnedAt = timeSec;
            o.tons = std::min(6.0f, 2.0f + v.tier);
            o.unitPrice = 6500.0f;
            o.rarityWeight = 9.0f;
        }

        if (killerIdx >= 0 && killerIdx != victimIdx && bots[killerIdx].alive) {
            Bot& k = bots[killerIdx];
            float bounty = std::max(4500.0f, hullForTier(v.tier).cost * 0.35f);
            k.credits += bounty;
            k.totalCreditsEarned += bounty;
            k.kills++;
            k.stepReward += 2.0f + 0.6f * v.tier + 0.15f * (bounty / 10000.0f);
        }

        // Reset victim to Tier 0 with 14s respawn timer
        v.tier = 0;
        v.credits = 0.0f;
        v.freeCargoTons = 0.0f; v.freeCargoValue = 0.0f;
        v.harvestCargoTons = 0.0f; v.harvestCargoValue = 0.0f;
        std::memset(v.ownedOutfits, 0, sizeof(v.ownedOutfits));
        v.respawnTimer = rng.uniform(12.0f, 18.0f);
        rebuildBotStats(v, true);
    }

    void steerToward(Bot& b, float gx, float gy, float standoff, bool evadeStar) {
        float dx = gx - b.x, dy = gy - b.y;
        float dist = std::hypot(dx, dy);
        float desiredVx = 0.0f, desiredVy = 0.0f;
        if (dist > standoff) {
            float speed = std::min(b.maxVel, std::sqrt(2.0f * b.accel * (dist - standoff)) * 0.92f);
            if (dist > 1.0f) {
                desiredVx = (dx / dist) * speed;
                desiredVy = (dy / dist) * speed;
            }
        }
        // Star keepout repulsion
        if (evadeStar) {
            float rOrig = std::hypot(b.x, b.y);
            if (rOrig < MEGA_STAR_KEEPOUT_RADIUS + 140.0f && rOrig > 1.0f) {
                float push = clampf((MEGA_STAR_KEEPOUT_RADIUS + 140.0f - rOrig) / 260.0f, 0.0f, 1.5f);
                desiredVx += (b.x / rOrig) * b.maxVel * push;
                desiredVy += (b.y / rOrig) * b.maxVel * push;
            } else if (rOrig > MEGA_BOT_ROAM_RADIUS) {
                desiredVx += (-b.x / rOrig) * b.maxVel * 0.8f;
                desiredVy += (-b.y / rOrig) * b.maxVel * 0.8f;
            }
        }
        float dvx = desiredVx - b.vx, dvy = desiredVy - b.vy;
        float dv = std::hypot(dvx, dvy);
        float maxDv = b.accel * SUB_DT;
        if (dv > maxDv && dv > 1e-4f) {
            b.vx += (dvx / dv) * maxDv;
            b.vy += (dvy / dv) * maxDv;
        } else {
            b.vx = desiredVx;
            b.vy = desiredVy;
        }
        float sp = std::hypot(b.vx, b.vy);
        if (sp > b.maxVel) { b.vx *= b.maxVel / sp; b.vy *= b.maxVel / sp; }
    }

    // Step 1 macro tick (0.5s): apply RL mode/dock/shop decisions, run heuristic bots, step 5x0.1s physics
    void stepMacro(const int* rlModeActs, const int* rlDockActs, const int* rlShopActs) {
        for (int i = 0; i < NUM_BOTS; i++) bots[i].stepReward = 0.0f;

        // 1. Apply macro decisions
        for (int i = 0; i < NUM_BOTS; i++) {
            Bot& b = bots[i];
            if (!b.alive) continue;

            if (b.docked) {
                if (b.isRl) {
                    // Shop choice while docked
                    if (!b.shoppedThisStep) {
                        executeShopChoice(i, rlShopActs[i]);
                        // Allow second purchase if still holding enough for hull (handled smoothly over ticks!)
                        if (rlShopActs[i] == 0) b.shoppedThisStep = true;
                    }
                    // Dock wait vs undock decision (respecting CONQUEST_BOT_MIN_DOCK_MS = 1.2s, max 18s)
                    if (b.dockedSeconds >= 18.0f || (b.dockedSeconds >= 1.2f && rlDockActs[i] == 1)) {
                        undockBot(i);
                    }
                } else {
                    // Baseline heuristic bot: fixed rule undock at >=1.2s AND >=98% shield & armor
                    if (b.dockedSeconds >= 1.2f
                        && (b.shield / std::max(1.0f, b.maxShield)) >= 0.98f
                        && (b.armor / std::max(1.0f, b.maxArmor)) >= 0.98f) {
                        undockBot(i);
                    }
                }
                continue;
            }

            if (b.landing) continue;

            int newMode = b.isRl ? rlModeActs[i] : heuristicModeDecision(i);
            if (newMode != b.mode) {
                b.mode = newMode;
                b.modeEnteredAt = timeSec;
            }
            // Refresh target bindings for the chosen mode
            TacticalScan sc = scanForBot(i);
            if (b.mode == 5) {
                b.targetBot = sc.bestOppIdx;
                if (b.targetBot < 0) b.mode = 0;
            } else {
                b.targetBot = -1;
            }
            if (b.mode == 4 || b.mode == 6) {
                b.targetPlanet = sc.safePlanetIdx;
            } else if (b.mode == 3) {
                b.targetPlanet = sc.harvestPlanetIdx;
            }
            if (b.mode == 1) b.targetRock = sc.richRockIdx;
            else if (b.mode == 0) b.targetRock = sc.nearestRockIdx;
        }

        // 2. Run 5 physics substeps (0.1s each)
        for (int sub = 0; sub < SUBSTEPS; sub++) {
            timeSec += SUB_DT;

            // Advance asteroids & ores
            for (int r = 0; r < NUM_ASTEROIDS; r++) {
                if (!rocks[r].alive) { spawnRock(r); continue; }
                rocks[r].x += rocks[r].vx * SUB_DT;
                rocks[r].y += rocks[r].vy * SUB_DT;
                float ro = std::hypot(rocks[r].x, rocks[r].y);
                if (ro < 480.0f || ro > 4400.0f) spawnRock(r);
            }
            for (int oi = 0; oi < oreCount; oi++) {
                if (!ores[oi].alive) continue;
                ores[oi].x += ores[oi].vx * SUB_DT;
                ores[oi].y += ores[oi].vy * SUB_DT;
            }

            // Advance bots
            for (int i = 0; i < NUM_BOTS; i++) {
                Bot& b = bots[i];
                if (!b.alive) {
                    b.respawnTimer -= SUB_DT;
                    if (b.respawnTimer <= 0.0f) {
                        b.alive = true;
                        int p = i % NUM_PLANETS;
                        float ang = rng.uniform(0.0f, TWO_PI_F);
                        b.x = planets[p].x + std::cos(ang) * 140.0f;
                        b.y = planets[p].y + std::sin(ang) * 140.0f;
                        b.vx = std::cos(ang) * 65.0f;
                        b.vy = std::sin(ang) * 65.0f;
                        rebuildBotStats(b, true);
                        b.mode = 0;
                    }
                    continue;
                }

                if (b.docked) {
                    b.dockedSeconds += SUB_DT;
                    // Exact gradual repair LANDED_REPAIR_RATE = 0.25/s!
                    b.shield = std::min(b.maxShield, b.shield + b.maxShield * LANDED_REPAIR_RATE * SUB_DT);
                    b.armor = std::min(b.maxArmor, b.armor + b.maxArmor * LANDED_REPAIR_RATE * SUB_DT);
                    continue;
                }

                // Passive shield/armor recharge & damage decay
                b.shield = std::min(b.maxShield, b.shield + b.shieldRech * SUB_DT);
                b.armor = std::min(b.maxArmor, b.armor + b.armorRech * SUB_DT);
                b.recentDmgAccum *= std::exp(-SUB_DT / 2.5f);

                // Landing descent (800ms, interruptible by damage!)
                if (b.landing) {
                    b.landingElapsed += SUB_DT;
                    if (b.landingElapsed >= 0.8f && b.landingPlanet >= 0) {
                        dockBotAtPlanet(i, b.landingPlanet, b.mode == 6);
                    }
                    continue;
                }

                // Execute mode behavior
                if (b.mode == 0 || b.mode == 1) {
                    // Mine asteroid & scoop nearby ore
                    float effMiningRate = b.isRl ? rlMiningAdv : 1.0f;
                    // First scoop any close ore!
                    int closeOre = -1;
                    float bestOD = 420.0f;
                    if (b.totalCargoTons() < b.cargoCap) {
                        for (int oi = 0; oi < oreCount; oi++) {
                            if (!ores[oi].alive || (timeSec - ores[oi].spawnedAt) < 0.65f) continue;
                            float d = std::hypot(ores[oi].x - b.x, ores[oi].y - b.y);
                            if (d < bestOD) { bestOD = d; closeOre = oi; }
                        }
                    }
                    if (closeOre >= 0) {
                        steerToward(b, ores[closeOre].x, ores[closeOre].y, 0.0f, true);
                    } else if (b.targetRock >= 0 && rocks[b.targetRock].alive) {
                        Rock& rk = rocks[b.targetRock];
                        steerToward(b, rk.x, rk.y, 140.0f, true);
                        float d = std::hypot(rk.x - b.x, rk.y - b.y);
                        if (d <= 360.0f) {
                            // Effective rock DPS (capped so starter rocks break in ~1.2s like real ECS)
                            float hitDps = std::min(b.dps * 0.45f, 80.0f + b.tier * 35.0f) * (b.miningMult / 2.5f) * effMiningRate;
                            rk.hp -= hitDps * SUB_DT;
                            if (rk.hp <= 0.0f) {
                                rk.alive = false;
                                if (oreCount < MAX_ORES) {
                                    FloatingOre& o = ores[oreCount++];
                                    o.alive = true;
                                    o.x = rk.x; o.y = rk.y;
                                    float a = rng.uniform(0.0f, TWO_PI_F);
                                    o.vx = std::cos(a) * 20.0f; o.vy = std::sin(a) * 20.0f;
                                    o.spawnedAt = timeSec;
                                    o.tons = 5.0f;
                                    o.unitPrice = rk.unitPrice;
                                    o.rarityWeight = rk.rarityWeight;
                                }
                            }
                        }
                    }
                } else if (b.mode == 2) {
                    // Scoop best ore
                    int bestO = -1; float bestSc = -1e9f;
                    for (int oi = 0; oi < oreCount; oi++) {
                        if (!ores[oi].alive || (timeSec - ores[oi].spawnedAt) < 0.65f) continue;
                        float d = std::hypot(ores[oi].x - b.x, ores[oi].y - b.y);
                        float sc = ores[oi].rarityWeight / (d + 100.0f);
                        if (sc > bestSc) { bestSc = sc; bestO = oi; }
                    }
                    if (bestO >= 0) steerToward(b, ores[bestO].x, ores[bestO].y, 0.0f, true);
                } else if (b.mode == 3) {
                    // Planetary orbital harvesting
                    int pIdx = std::clamp(b.targetPlanet, 0, NUM_PLANETS - 1);
                    const Planet& p = planets[pIdx];
                    steerToward(b, p.x, p.y, 155.0f, true);
                    float d = std::hypot(p.x - b.x, p.y - b.y);
                    float sp = std::hypot(b.vx, b.vy);
                    bool underFire = (timeSec - b.lastDamagedAt) < 1.5f;
                    if (d <= p.radius + 220.0f && sp < 120.0f && !underFire && b.totalCargoTons() < b.cargoCap) {
                        b.harvestAccum += SUB_DT;
                        while (b.harvestAccum >= b.harvestInterval && b.totalCargoTons() < b.cargoCap) {
                            b.harvestAccum -= b.harvestInterval;
                            b.harvestCargoTons += 1.0f;
                            b.harvestCargoValue += p.harvestUnitPrice;
                            b.harvestOriginPlanet = pIdx;
                        }
                    }
                } else if (b.mode == 4 || b.mode == 6) {
                    // Haul/Dock or Retreat to safe planet
                    int pIdx = std::clamp(b.targetPlanet, 0, NUM_PLANETS - 1);
                    const Planet& p = planets[pIdx];
                    steerToward(b, p.x, p.y, 0.0f, true);
                    float d = std::hypot(p.x - b.x, p.y - b.y);
                    bool underFire = (b.mode == 6) && ((timeSec - b.lastDamagedAt) < 3.0f);
                    if (d <= p.radius + 75.0f && !underFire && timeSec >= b.landingRetryUntil) {
                        b.landing = true;
                        b.landingElapsed = 0.0f;
                        b.landingPlanet = pIdx;
                        b.vx *= 0.2f; b.vy *= 0.2f;
                    }
                } else if (b.mode == 5) {
                    // Combat attack!
                    if (b.targetBot >= 0 && bots[b.targetBot].alive && !bots[b.targetBot].docked) {
                        Bot& tgt = bots[b.targetBot];
                        float dist = std::hypot(tgt.x - b.x, tgt.y - b.y);
                        steerToward(b, tgt.x, tgt.y, 260.0f, true);
                        // Update simulated dogfight disengage signal
                        float selfR = b.combatRating();
                        float tgtR = tgt.combatRating();
                        b.dogfightDisengageSig = ((tgtR > selfR * 1.35f) || (b.hpRatio() < 0.30f && tgtR > selfR * 0.9f)) ? 0.9f : 0.05f;
                        if (dist <= 760.0f) {
                            // Hit accuracy depends on agility ratio + RL micro-dogfighter advantage!
                            float skillMult = (b.isRl ? rlCombatAdv : 1.0f) / (tgt.isRl ? rlCombatAdv : 1.0f);
                            float rangeFactor = clampf(1.0f - (dist - 220.0f) / 850.0f, 0.25f, 1.0f);
                            float hitProb = clampf(0.38f * rangeFactor * skillMult, 0.12f, 0.72f);
                            float dmg = b.dps * hitProb * SUB_DT * rng.uniform(0.75f, 1.25f);
                            // Apply damage to target
                            if (tgt.shield > 0.0f) {
                                tgt.shield = std::max(0.0f, tgt.shield - dmg);
                            } else {
                                tgt.armor = std::max(0.0f, tgt.armor - dmg);
                            }
                            tgt.recentDmgAccum += dmg;
                            tgt.lastDamagedAt = timeSec;
                            tgt.lastAttacker = i;
                            if (tgt.landing) {
                                // Damage interrupts landing descent!
                                tgt.landing = false;
                                tgt.landingRetryUntil = timeSec + 2.5f;
                            }
                            if (tgt.armor <= 0.0f) {
                                killBot(b.targetBot, i);
                            }
                        }
                    } else {
                        b.dogfightDisengageSig = 0.0f;
                    }
                }

                // Integrate position
                b.x += b.vx * SUB_DT;
                b.y += b.vy * SUB_DT;

                // Solar corona heat hazard
                float rOrig = std::hypot(b.x, b.y);
                if (rOrig < MEGA_STAR_CORONA_RADIUS) {
                    float prox = clampf((MEGA_STAR_CORONA_RADIUS - rOrig) / (MEGA_STAR_CORONA_RADIUS - MEGA_STAR_RADIUS), 0.0f, 1.0f);
                    float dmg = 24.0f * (0.35f + prox * 1.25f) * SUB_DT;
                    if (b.shield > 0.0f) b.shield = std::max(0.0f, b.shield - dmg);
                    else b.armor = std::max(0.0f, b.armor - dmg * 0.85f);
                    b.stepReward -= 0.01f;
                    if (b.armor <= 0.0f) killBot(i, -1);
                }

                // Tractor pull & ore scooping (available in any non-docked mode!)
                if (b.alive && b.totalCargoTons() < b.cargoCap) {
                    float pickupR = 32.0f + b.tier * 2.5f;
                    for (int oi = 0; oi < oreCount; oi++) {
                        FloatingOre& o = ores[oi];
                        if (!o.alive || (timeSec - o.spawnedAt) < 0.65f) continue;
                        float dx = b.x - o.x, dy = b.y - o.y;
                        float d = std::hypot(dx, dy);
                        if (d <= pickupR) {
                            float space = std::max(0.0f, b.cargoCap - b.totalCargoTons());
                            float take = std::min(o.tons, space);
                            if (take > 0.0f) {
                                b.freeCargoTons += take;
                                b.freeCargoValue += take * o.unitPrice;
                                o.tons -= take;
                                if (o.tons < 0.5f) o.alive = false;
                            }
                        } else if (d <= b.magnetRadius && d > 1.0f) {
                            float pull = 280.0f * SUB_DT;
                            o.vx += (dx / d) * pull;
                            o.vy += (dy / d) * pull;
                            float osp = std::hypot(o.vx, o.vy);
                            if (osp > 240.0f) { o.vx *= 240.0f / osp; o.vy *= 240.0f / osp; }
                        }
                    }
                }
            }

            // Compact dead ores
            int wO = 0;
            for (int oi = 0; oi < oreCount; oi++) {
                if (ores[oi].alive) ores[wO++] = ores[oi];
            }
            oreCount = wO;
        }

        stepCount++;
        // End-of-match leaderboard rank bonus!
        if (stepCount >= MATCH_STEPS) {
            float scores[NUM_BOTS];
            for (int i = 0; i < NUM_BOTS; i++) {
                scores[i] = bots[i].tier * 100000.0f + bots[i].netWorth(shop) + bots[i].kills * 25000.0f;
            }
            for (int i = 0; i < numRlBots; i++) {
                int better = 0;
                for (int j = 0; j < NUM_BOTS; j++) {
                    if (j != i && scores[j] > scores[i]) better++;
                }
                if (better == 0) bots[i].stepReward += 6.0f;
                else if (better <= 2) bots[i].stepReward += 3.0f;
                else if (better <= 5) bots[i].stepReward += 1.0f;
            }
        }
    }
};

struct MacroBatch {
    int numArenas = 0;
    int rlPerArena = 4;
    int numThreads = 8;
    std::vector<MegaArena> arenas;
};

} // namespace

extern "C" {

void* macro_create(int numArenas, int rlPerArena, uint64_t seed, int numThreads) {
    auto* b = new MacroBatch();
    b->numArenas = numArenas;
    b->rlPerArena = std::clamp(rlPerArena, 1, NUM_BOTS);
    b->numThreads = std::max(1, std::min(numThreads, numArenas));
    b->arenas.resize(numArenas);
    for (int i = 0; i < numArenas; i++) {
        b->arenas[i].rng = Rng(seed + static_cast<uint64_t>(i + 1) * 0x9E3779B97F4A7C15ULL);
        b->arenas[i].reset(b->rlPerArena);
    }
    return b;
}

void macro_destroy(void* ptr) {
    delete static_cast<MacroBatch*>(ptr);
}

void macro_get_obs(void* ptr,
                   float* outModeObs, uint32_t* outModeMask,
                   float* outDockObs, uint8_t* outIsDocked, uint8_t* outIsAlive,
                   float* outShopFeats, uint32_t* outShopMask, uint8_t* outNeedShop) {
    auto* b = static_cast<MacroBatch*>(ptr);
    int R = b->rlPerArena;
    for (int a = 0; a < b->numArenas; a++) {
        const MegaArena& ar = b->arenas[a];
        for (int r = 0; r < R; r++) {
            int flat = a * R + r;
            const Bot& bot = ar.bots[r];
            outIsAlive[flat] = bot.alive ? 1 : 0;
            outIsDocked[flat] = (bot.alive && bot.docked) ? 1 : 0;
            outNeedShop[flat] = (bot.alive && bot.docked && !bot.shoppedThisStep) ? 1 : 0;
            ar.buildModeObs(r, outModeObs + flat * MODE_OBS_DIM, outModeMask + flat);
            ar.buildDockObs(r, outDockObs + flat * DOCK_OBS_DIM);
            if (outNeedShop[flat]) {
                ar.buildShopCandidates(r, outShopFeats + flat * MAX_SHOP_ITEMS * SHOP_FEAT_DIM, outShopMask + flat);
            } else {
                outShopMask[flat] = 1u;
            }
        }
    }
}

void macro_step_batch(void* ptr,
                      const int* modeActs, const int* dockActs, const int* shopActs,
                      float* outRew, float* outDone,
                      float* outRlTier, float* outHeurTier,
                      float* outRlWorth, float* outHeurWorth,
                      float* outRlKills, float* outHeurKills,
                      float* outRlDeaths, float* outHeurDeaths) {
    auto* b = static_cast<MacroBatch*>(ptr);
    int A = b->numArenas;
    int R = b->rlPerArena;
    int T = b->numThreads;

    auto runRange = [&](int start, int end) {
        for (int a = start; a < end; a++) {
            MegaArena& ar = b->arenas[a];
            ar.stepMacro(modeActs + a * R, dockActs + a * R, shopActs + a * R);
            bool done = (ar.stepCount >= MATCH_STEPS);
            float rlT = 0, hT = 0, rlW = 0, hW = 0, rlK = 0, hK = 0, rlD = 0, hD = 0;
            for (int r = 0; r < R; r++) {
                int flat = a * R + r;
                outRew[flat] = ar.bots[r].stepReward;
                outDone[flat] = done ? 1.0f : 0.0f;
                rlT += ar.bots[r].tier;
                rlW += ar.bots[r].netWorth(ar.shop);
                rlK += ar.bots[r].kills;
                rlD += ar.bots[r].deaths;
            }
            int H = NUM_BOTS - R;
            for (int h = R; h < NUM_BOTS; h++) {
                hT += ar.bots[h].tier;
                hW += ar.bots[h].netWorth(ar.shop);
                hK += ar.bots[h].kills;
                hD += ar.bots[h].deaths;
            }
            outRlTier[a] = rlT / std::max(1, R);
            outHeurTier[a] = H > 0 ? (hT / H) : 0.0f;
            outRlWorth[a] = rlW / std::max(1, R);
            outHeurWorth[a] = H > 0 ? (hW / H) : 0.0f;
            outRlKills[a] = rlK / std::max(1, R);
            outHeurKills[a] = H > 0 ? (hK / H) : 0.0f;
            outRlDeaths[a] = rlD / std::max(1, R);
            outHeurDeaths[a] = H > 0 ? (hD / H) : 0.0f;
            if (done) {
                ar.reset(R);
            }
        }
    };

    if (T <= 1 || A < 16) {
        runRange(0, A);
        return;
    }
    std::vector<std::thread> workers;
    workers.reserve(T);
    int chunk = (A + T - 1) / T;
    for (int t = 0; t < T; t++) {
        int s = t * chunk;
        int e = std::min(A, s + chunk);
        if (s >= e) break;
        workers.emplace_back([=, &runRange]() { runRange(s, e); });
    }
    for (auto& th : workers) th.join();
}

} // extern "C"

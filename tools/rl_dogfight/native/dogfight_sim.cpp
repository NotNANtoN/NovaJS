/**
 * Ultra-fast multi-threaded C++20 exact-physics mirror of NovaJS `ffa_mega`
 * dogfight combat (20 Hz, dt = 50ms) for PPO + Self-Play League training.
 *
 * Parity-verified against NovaJS TypeScript ECS (`MovementPlugin`,
 * `WeaponPlugin`, `ProjectilePlugin`, `CollisionsPlugin`, `HealthPlugin`,
 * `MegaSystemPlugin`, `FollowAI`).
 */
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <thread>
#include <vector>

namespace {

constexpr float PI_F = 3.14159265358979323846f;
constexpr float TWO_PI_F = 6.28318530717958647692f;
constexpr float DT = 0.05f; // 50 ms (20 Hz)
constexpr float DT_MS = 50.0f;

constexpr float MEGA_STAR_RADIUS = 175.0f;
constexpr float MEGA_STAR_CORONA_RADIUS = 340.0f;
constexpr float MEGA_STAR_HEAT_DPS = 24.0f;
constexpr float MEGA_SAFE_RADIUS = 4600.0f;

constexpr int OBS_DIM = 40;
constexpr int H1 = 64;
constexpr int H2 = 32;
constexpr int ACT_DIM = 6;
constexpr int MAX_SHIPS = 4;
constexpr int MAX_PROJS = 96;
constexpr int MAX_WEAPONS_PER_SHIP = 3;
constexpr int MAX_LEAGUE_SIZE = 16;
constexpr int MAX_EPISODE_STEPS = 600; // 30s at 20Hz

inline float clampf(float v, float lo, float hi) {
    return v < lo ? lo : (v > hi ? hi : v);
}

inline float wrapAngle(float a) {
    if (a >= -PI_F && a < PI_F) return a;
    a = std::fmod(a, TWO_PI_F);
    if (a >= PI_F) a -= TWO_PI_F;
    if (a < -PI_F) a += TWO_PI_F;
    return a;
}

inline float wrapAngleDiff(float from, float to) {
    return wrapAngle(to - from);
}

inline float headingFromVec(float dx, float dy) {
    return std::atan2(dx, -dy);
}

inline float fastSigmoid(float x) {
    if (x >= 12.0f) return 1.0f;
    if (x <= -12.0f) return 0.0f;
    return 1.0f / (1.0f + std::exp(-x));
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
    inline float uniform(float lo, float hi) {
        return lo + (hi - lo) * nextFloat();
    }
    inline int randInt(int n) {
        return static_cast<int>(nextU32() % static_cast<uint32_t>(n));
    }
};

struct WeaponSpec {
    float reloadMs;
    float durationMs;
    float speed;
    float shieldDmg;
    float armorDmg;
    int count;
    bool isTurret;
    bool isSecondary;
    bool isGuided;
    float turnRate;
};

struct HullSpec {
    int tier;
    float maxShield;
    float shieldRecharge;
    float maxArmor;
    float armorRecharge;
    float maxVel;
    float accel;
    float turnRate;
    float mass;
    float hitRadius; // approximates box halfSize + 3
    int numWeapons;
    WeaponSpec weapons[MAX_WEAPONS_PER_SHIP];
    float combatRating;
};

// Exact match to `buildConquestSimGameData()` in `conquest_sim_harness.ts`
// Plus optional secondary missile loadout in randomized mode!
HullSpec makeHullSpec(int tier, bool addSecondaryMissile = false, Rng* rng = nullptr) {
    tier = std::clamp(tier, 0, 7);
    HullSpec h{};
    h.tier = tier;
    h.maxShield = 55.0f + tier * 110.0f + tier * tier * 35.0f;
    h.shieldRecharge = 2.0f + tier * 2.5f;
    h.maxArmor = 45.0f + tier * 85.0f + tier * tier * 28.0f;
    h.armorRecharge = 0.0f;
    h.maxVel = std::max(230.0f, 345.0f - tier * 14.0f + ((tier == 1 || tier == 2) ? 35.0f : 0.0f));
    h.accel = std::max(160.0f, 290.0f - tier * 16.0f);
    h.turnRate = std::max(1.5f, 3.4f - tier * 0.22f);
    h.mass = 30.0f + tier * 85.0f + tier * tier * 35.0f;
    float halfSize = tier >= 5 ? 32.0f : (tier >= 2 ? 24.0f : 18.0f);
    h.hitRadius = halfSize * 1.12f + 3.0f; // equivalent effective radius to rotated box

    // Domain randomization of physics +/-12% when rng supplied (generalizes to retail hulls)
    if (rng) {
        h.maxVel *= rng->uniform(0.90f, 1.12f);
        h.accel *= rng->uniform(0.90f, 1.12f);
        h.turnRate *= rng->uniform(0.88f, 1.15f);
    }

    auto wLightBlaster  = WeaponSpec{180, 950, 820, 14, 12, 1, false, false, false, 0};
    auto wMedBlaster    = WeaponSpec{160, 1050, 860, 22, 18, 1, false, false, false, 0};
    auto wLightTurret   = WeaponSpec{220, 1000, 820, 16, 14, 1, true,  false, false, 0};
    auto wHeavyBlaster  = WeaponSpec{150, 1150, 900, 34, 28, 1, false, false, false, 0};
    auto wMedTurret     = WeaponSpec{180, 1150, 860, 28, 24, 1, true,  false, false, 0};
    auto wRailgun       = WeaponSpec{200, 1250, 1020, 52, 48, 1, false, false, false, 0};
    auto wHeavyTurret   = WeaponSpec{160, 1250, 900, 46, 42, 1, true,  false, false, 0};
    auto wCapBattery    = WeaponSpec{140, 1350, 940, 68, 64, 1, true,  false, false, 0};
    auto wMissile       = WeaponSpec{1200, 2400, 560, 45, 45, 1, false, true,  true,  3.8f};

    h.numWeapons = 0;
    switch (tier) {
        case 0:
            h.weapons[h.numWeapons++] = wLightBlaster;
            break;
        case 1:
            h.weapons[h.numWeapons++] = wMedBlaster;
            break;
        case 2:
            wMedBlaster.count = 2;
            h.weapons[h.numWeapons++] = wMedBlaster;
            h.weapons[h.numWeapons++] = wLightTurret;
            break;
        case 3:
            wHeavyBlaster.count = 2;
            h.weapons[h.numWeapons++] = wHeavyBlaster;
            h.weapons[h.numWeapons++] = wMedTurret;
            break;
        case 4:
            wRailgun.count = 2;
            wMedTurret.count = 2;
            h.weapons[h.numWeapons++] = wRailgun;
            h.weapons[h.numWeapons++] = wMedTurret;
            break;
        case 5:
            wRailgun.count = 2;
            wHeavyTurret.count = 2;
            h.weapons[h.numWeapons++] = wRailgun;
            h.weapons[h.numWeapons++] = wHeavyTurret;
            break;
        case 6:
            wHeavyTurret.count = 3;
            h.weapons[h.numWeapons++] = wHeavyTurret;
            h.weapons[h.numWeapons++] = wCapBattery;
            break;
        default:
            wCapBattery.count = 3;
            h.weapons[h.numWeapons++] = wCapBattery;
            break;
    }
    if (addSecondaryMissile && h.numWeapons < MAX_WEAPONS_PER_SHIP) {
        // Scale missile damage slightly with tier so it's meaningful across tiers
        float scale = 0.6f + 0.18f * tier;
        wMissile.shieldDmg = 32.0f * scale;
        wMissile.armorDmg = 30.0f * scale;
        h.weapons[h.numWeapons++] = wMissile;
    }

    // Compute exact NovaJS evaluateShipCombatProfile combatRating
    float dps = 0.0f;
    for (int i = 0; i < h.numWeapons; i++) {
        const auto& w = h.weapons[i];
        float dmg = w.shieldDmg + w.armorDmg;
        float reloadSec = std::max(0.08f, w.reloadMs / 1000.0f);
        float roleW = w.isTurret ? 1.15f : 1.0f;
        dps += (dmg / reloadSec) * w.count * roleW;
    }
    float agility = 0.85f + std::min(0.45f, h.maxVel / 1100.0f) + std::min(0.15f, h.turnRate / 25.0f);
    h.combatRating = std::sqrt(std::max(15.0f, h.maxShield + h.maxArmor) * std::max(5.0f, dps)) * agility;
    return h;
}

// Stage 1: pure fixed-forward-gun ships across full speed/turn/HP spectrum so
// the policy MUST master dead-eye lead aiming & dodging before getting 360° turrets!
HullSpec makeStage1GunHull(int tier, Rng* rng) {
    HullSpec h = makeHullSpec(tier, false, rng);
    // Replace any turrets with fixed forward guns of equivalent DPS
    for (int i = 0; i < h.numWeapons; i++) {
        h.weapons[i].isTurret = false;
    }
    return h;
}

float liveCombatRating(const HullSpec& h, float shield, float armor) {
    float effHp = std::max(0.0f, shield) + std::max(0.0f, armor);
    float dps = 0.0f;
    for (int i = 0; i < h.numWeapons; i++) {
        const auto& w = h.weapons[i];
        float reloadSec = std::max(0.08f, w.reloadMs / 1000.0f);
        dps += ((w.shieldDmg + w.armorDmg) / reloadSec) * w.count * (w.isTurret ? 1.15f : 1.0f);
    }
    float agility = 0.85f + std::min(0.45f, h.maxVel / 1100.0f) + std::min(0.15f, h.turnRate / 25.0f);
    return std::sqrt(std::max(15.0f, effHp) * std::max(5.0f, dps)) * agility;
}

// First-order intercept lead angle (exact match to NovaJS `guidance.ts`)
float leadAimAngle(float sx, float sy, float svx, float svy,
                   float tx, float ty, float tvx, float tvy, float shotSpeed) {
    float dx = tx - sx;
    float dy = ty - sy;
    if (shotSpeed <= 1.0f) return headingFromVec(dx, dy);
    float rvx = tvx - svx;
    float rvy = tvy - svy;
    float a = rvx * rvx + rvy * rvy - shotSpeed * shotSpeed;
    float b = 2.0f * (dx * rvx + dy * rvy);
    float c = dx * dx + dy * dy;
    float t = -1.0f;
    if (std::fabs(a) < 1e-4f) {
        if (std::fabs(b) > 1e-4f) t = -c / b;
    } else {
        float disc = b * b - 4.0f * a * c;
        if (disc >= 0.0f) {
            float sq = std::sqrt(disc);
            float t1 = (-b - sq) / (2.0f * a);
            float t2 = (-b + sq) / (2.0f * a);
            if (t1 > 0.0f && t2 > 0.0f) t = std::min(t1, t2);
            else if (t1 > 0.0f) t = t1;
            else if (t2 > 0.0f) t = t2;
        }
    }
    if (t > 0.0f && t < 3.0f) {
        return headingFromVec(dx + rvx * t, dy + rvy * t);
    }
    return headingFromVec(dx, dy);
}

struct MlpPolicy {
    bool valid = false;
    float w1[H1 * OBS_DIM];
    float b1[H1];
    float w2[H2 * H1];
    float b2[H2];
    float w3[ACT_DIM * H2];
    float b3[ACT_DIM];

    void eval(const float* obs, float* out) const {
        float h1[H1];
        float h2[H2];
        for (int i = 0; i < H1; i++) {
            float s = b1[i];
            const float* row = w1 + i * OBS_DIM;
            for (int j = 0; j < OBS_DIM; j++) s += row[j] * obs[j];
            h1[i] = std::tanh(s);
        }
        for (int i = 0; i < H2; i++) {
            float s = b2[i];
            const float* row = w2 + i * H1;
            for (int j = 0; j < H1; j++) s += row[j] * h1[j];
            h2[i] = std::tanh(s);
        }
        for (int i = 0; i < ACT_DIM; i++) {
            float s = b3[i];
            const float* row = w3 + i * H2;
            for (int j = 0; j < H2; j++) s += row[j] * h2[j];
            out[i] = (i == 0) ? std::tanh(s) : fastSigmoid(s);
        }
    }
};

struct Ship {
    bool alive = false;
    HullSpec hull;
    float x = 0, y = 0;
    float vx = 0, vy = 0;
    float rot = 0;
    float shield = 0;
    float armor = 0;
    float energy = 1.0f;
    float shotsOwed[MAX_WEAPONS_PER_SHIP] = {1.0f, 1.0f, 1.0f};
    int secondaryAmmo = 8;
    int targetIdx = -1;
    // Opponent control type: -1 = RL learner, -2 = FollowAI heuristic, >=0 = league slot
    int controller = -2;
    // FollowAI maneuver state
    float breakawayUntil = 0.0f;
    bool inBreakaway = false;
    int orbitSign = 1;
    float lastDmgDealt = 0.0f;
    int shotsFiredStep = 0;
    int secFiredStep = 0;
    int hitsLandedStep = 0;
    int missedPrimaryStep = 0;
    int missedSecondaryStep = 0;
};

struct Projectile {
    bool alive = false;
    int sourceIdx = -1;
    int targetIdx = -1;
    float x = 0, y = 0;
    float prevX = 0, prevY = 0;
    float vx = 0, vy = 0;
    float rot = 0;
    float ageMs = 0;
    float maxAgeMs = 1000;
    float shieldDmg = 10;
    float armorDmg = 10;
    float speed = 820;
    float turnRate = 0;
    bool guided = false;
    bool isSecondary = false;
};

struct Env {
    Rng rng;
    int stage = 1;
    int numShips = 2;
    int stepCount = 0;
    float timeMs = 0.0f;
    int stallTicks = 0;
    float prevSelfHp = 1.0f;
    float prevEnemyHp[MAX_SHIPS] = {};
    float totalDmgDealtNorm = 0.0f;
    float totalDmgTakenNorm = 0.0f;
    Ship ships[MAX_SHIPS];
    Projectile projs[MAX_PROJS];
    int projCount = 0;
};

struct ContextRing {
    static constexpr int N = 16;
    float dirX[N];
    float dirY[N];
    float angles[N];
    ContextRing() {
        for (int i = 0; i < N; i++) {
            float a = (i * TWO_PI_F) / N;
            angles[i] = a;
            dirX[i] = std::sin(a);
            dirY[i] = -std::cos(a);
        }
    }
};
const ContextRing CTX_RING;

void buildObsForShip(const Env& env, int selfIdx, float* out) {
    const Ship& self = env.ships[selfIdx];
    if (!self.alive) {
        std::memset(out, 0, OBS_DIM * sizeof(float));
        return;
    }

    float sinT = std::sin(self.rot);
    float cosT = std::cos(self.rot);
    float invMaxV = 1.0f / std::max(80.0f, self.hull.maxVel);

    // 1. Self state (0..7)
    float egoVx = self.vx * cosT + self.vy * sinT;
    float egoVy = self.vx * sinT - self.vy * cosT;
    float speed = std::hypot(self.vx, self.vy);
    out[0] = clampf(egoVx * invMaxV, -1.0f, 1.0f);
    out[1] = clampf(egoVy * invMaxV, -1.0f, 1.0f);
    out[2] = clampf(speed * invMaxV, 0.0f, 1.0f);
    out[3] = clampf(self.hull.maxShield > 0 ? self.shield / self.hull.maxShield : 0.0f, 0.0f, 1.0f);
    out[4] = clampf(self.hull.maxArmor > 0 ? self.armor / self.hull.maxArmor : 0.0f, 0.0f, 1.0f);
    out[5] = clampf(self.energy, 0.0f, 1.0f);

    float primReady = 0.0f;
    float secReady = 0.0f;
    for (int w = 0; w < self.hull.numWeapons; w++) {
        if (self.hull.weapons[w].isSecondary) {
            if (self.secondaryAmmo > 0 && self.shotsOwed[w] >= 0.99f) secReady = 1.0f;
        } else {
            if (self.shotsOwed[w] >= 0.99f) primReady = 1.0f;
        }
    }
    out[6] = primReady;
    out[7] = secReady;

    // Find nearest and 2nd nearest alive opponents
    int best1 = -1, best2 = -1;
    float d1Sq = 1e30f, d2Sq = 1e30f;
    for (int i = 0; i < env.numShips; i++) {
        if (i == selfIdx || !env.ships[i].alive) continue;
        float dx = env.ships[i].x - self.x;
        float dy = env.ships[i].y - self.y;
        float dSq = dx * dx + dy * dy;
        if (dSq < d1Sq) {
            best2 = best1; d2Sq = d1Sq;
            best1 = i; d1Sq = dSq;
        } else if (dSq < d2Sq) {
            best2 = i; d2Sq = dSq;
        }
    }

    float selfRating = liveCombatRating(self.hull, self.shield, self.armor);

    // 2. Primary opponent (8..17) - unit ego bearing + normalized dist for razor-sharp aiming
    if (best1 >= 0) {
        const Ship& tgt = env.ships[best1];
        float dx = tgt.x - self.x;
        float dy = tgt.y - self.y;
        float dist = std::sqrt(d1Sq);
        float relX = dx * cosT + dy * sinT;
        float relY = dx * sinT - dy * cosT;
        float invDist = dist > 1e-4f ? (1.0f / dist) : 0.0f;
        float dvx = tgt.vx - self.vx;
        float dvy = tgt.vy - self.vy;
        float relVx = dvx * cosT + dvy * sinT;
        float relVy = dvx * sinT - dvy * cosT;
        float relH = tgt.rot - self.rot;
        float oppRating = liveCombatRating(tgt.hull, tgt.shield, tgt.armor);
        float relRating = clampf(std::log2(std::max(1.0f, selfRating) / std::max(1.0f, oppRating)) * 0.5f, -1.0f, 1.0f);

        out[8]  = dist > 1e-4f ? clampf(relX * invDist, -1.0f, 1.0f) : 0.0f;
        out[9]  = dist > 1e-4f ? clampf(relY * invDist, -1.0f, 1.0f) : 1.0f;
        out[10] = clampf(dist / 1200.0f, 0.0f, 1.0f);
        out[11] = clampf(relVx / 600.0f, -1.0f, 1.0f);
        out[12] = clampf(relVy / 600.0f, -1.0f, 1.0f);
        out[13] = std::sin(relH);
        out[14] = std::cos(relH);
        out[15] = clampf(tgt.hull.maxShield > 0 ? tgt.shield / tgt.hull.maxShield : 0.0f, 0.0f, 1.0f);
        out[16] = clampf(tgt.hull.maxArmor > 0 ? tgt.armor / tgt.hull.maxArmor : 0.0f, 0.0f, 1.0f);
        out[17] = relRating;
    } else {
        for (int k = 8; k < 18; k++) out[k] = 0.0f;
    }

    // 3. Second threat (18..23)
    if (best2 >= 0) {
        const Ship& t2 = env.ships[best2];
        float dx2 = t2.x - self.x;
        float dy2 = t2.y - self.y;
        float dist2 = std::sqrt(d2Sq);
        float dv2x = t2.vx - self.vx;
        float dv2y = t2.vy - self.vy;
        float aimingAtMe = 0.0f;
        if (dist2 > 1e-4f) {
            float ux = -dx2 / dist2;
            float uy = -dy2 / dist2;
            aimingAtMe = clampf(std::sin(t2.rot) * ux + (-std::cos(t2.rot)) * uy, -1.0f, 1.0f);
        }
        float maxHp2 = t2.hull.maxShield + t2.hull.maxArmor;
        float curHp2 = std::max(0.0f, t2.shield) + std::max(0.0f, t2.armor);
        out[18] = clampf((dx2 * cosT + dy2 * sinT) / 1200.0f, -1.0f, 1.0f);
        out[19] = clampf((dx2 * sinT - dy2 * cosT) / 1200.0f, -1.0f, 1.0f);
        out[20] = clampf((dv2x * cosT + dv2y * sinT) / 600.0f, -1.0f, 1.0f);
        out[21] = clampf((dv2x * sinT - dv2y * cosT) / 600.0f, -1.0f, 1.0f);
        out[22] = aimingAtMe;
        out[23] = clampf(maxHp2 > 0 ? curHp2 / maxHp2 : 0.0f, 0.0f, 1.0f);
    } else {
        for (int k = 18; k < 24; k++) out[k] = 0.0f;
    }

    // 4. Top 3 closest incoming hostile projectiles sorted by TCA (24..35)
    struct CandP { float tca; int idx; };
    CandP top3[3] = {{1e9f, -1}, {1e9f, -1}, {1e9f, -1}};
    for (int i = 0; i < env.projCount; i++) {
        const Projectile& p = env.projs[i];
        if (!p.alive || p.sourceIdx == selfIdx) continue;
        float rx = p.x - self.x;
        float ry = p.y - self.y;
        if (rx * rx + ry * ry > 900.0f * 900.0f) continue;
        float rvx = p.vx - self.vx;
        float rvy = p.vy - self.vy;
        float vSq = rvx * rvx + rvy * rvy;
        float tca = vSq > 1e-3f ? std::max(0.0f, -(rx * rvx + ry * rvy) / vSq) : 2.0f;
        if (tca > 2.0f) continue;
        if (tca < top3[2].tca) {
            top3[2] = {tca, i};
            if (top3[2].tca < top3[1].tca) std::swap(top3[2], top3[1]);
            if (top3[1].tca < top3[0].tca) std::swap(top3[1], top3[0]);
        }
    }
    for (int s = 0; s < 3; s++) {
        int base = 24 + s * 4;
        if (top3[s].idx >= 0) {
            const Projectile& p = env.projs[top3[s].idx];
            float rx = p.x - self.x;
            float ry = p.y - self.y;
            float rvx = p.vx - self.vx;
            float rvy = p.vy - self.vy;
            out[base + 0] = clampf((rx * cosT + ry * sinT) / 600.0f, -1.0f, 1.0f);
            out[base + 1] = clampf((rx * sinT - ry * cosT) / 600.0f, -1.0f, 1.0f);
            out[base + 2] = clampf((rvx * cosT + rvy * sinT) / 900.0f, -1.0f, 1.0f);
            out[base + 3] = clampf((rvx * sinT - rvy * cosT) / 900.0f, -1.0f, 1.0f);
        } else {
            out[base + 0] = 0.0f; out[base + 1] = 0.0f;
            out[base + 2] = 0.0f; out[base + 3] = 0.0f;
        }
    }

    // 5. Mega-System hazards (36..39)
    float rOrig = std::hypot(self.x, self.y);
    if (rOrig > 1e-4f) {
        float ux = -self.x / rOrig;
        float uy = -self.y / rOrig;
        out[36] = clampf(ux * cosT + uy * sinT, -1.0f, 1.0f);
        out[37] = clampf(ux * sinT - uy * cosT, -1.0f, 1.0f);
    } else {
        out[36] = 0.0f;
        out[37] = 1.0f;
    }
    out[38] = clampf((900.0f - rOrig) / (900.0f - MEGA_STAR_CORONA_RADIUS), 0.0f, 1.0f);
    out[39] = clampf((rOrig - 3400.0f) / (MEGA_SAFE_RADIUS - 3400.0f), 0.0f, 1.0f);
}

// NovaJS FollowAI + Context Steering projectile avoidance + ShootAllWeaponsAI heuristic
// When `bcExpertMode = true`, uses a clean deterministic dead-eye lead-aim + bullet-dodge
// policy (no random broadside +90deg offset) so BC warm-start gives laser-sharp aim!
void computeFollowAiAction(Env& env, int idx, float* outAct, bool bcExpertMode = false) {
    Ship& self = env.ships[idx];
    // Find nearest alive opponent
    int tgtIdx = -1;
    float bestDSq = 1e30f;
    for (int i = 0; i < env.numShips; i++) {
        if (i == idx || !env.ships[i].alive) continue;
        float dx = env.ships[i].x - self.x;
        float dy = env.ships[i].y - self.y;
        float dSq = dx * dx + dy * dy;
        if (dSq < bestDSq) { bestDSq = dSq; tgtIdx = i; }
    }
    self.targetIdx = tgtIdx;
    if (tgtIdx < 0) {
        outAct[0] = 0; outAct[1] = 0; outAct[2] = 0; outAct[3] = 0; outAct[4] = 0; outAct[5] = 0;
        return;
    }
    const Ship& tgt = env.ships[tgtIdx];
    float dx = tgt.x - self.x;
    float dy = tgt.y - self.y;
    float dist = std::sqrt(bestDSq);

    // Primary forward weapon speed & effective range
    float shotSpeed = 860.0f;
    float effRange = 800.0f;
    bool hasForwardGun = false;
    for (int w = 0; w < self.hull.numWeapons; w++) {
        const auto& wp = self.hull.weapons[w];
        if (!wp.isSecondary && !wp.isTurret) {
            shotSpeed = wp.speed;
            effRange = std::min(1000.0f, wp.speed * wp.durationMs * 0.001f);
            hasForwardGun = true;
            break;
        }
    }
    if (!hasForwardGun && self.hull.numWeapons > 0) {
        effRange = std::min(1000.0f, self.hull.weapons[0].speed * self.hull.weapons[0].durationMs * 0.001f);
    }

    float leadAng = leadAimAngle(self.x, self.y, self.vx, self.vy, tgt.x, tgt.y, tgt.vx, tgt.vy, shotSpeed);
    float toTargetAng = headingFromVec(dx, dy);

    // Context steering rings (matches NovaJS `ai_steering.ts` dogfight/broadside/skirmish + projectile dodge)
    float interest[16] = {};
    float danger[16] = {};

    auto addDirInterest = [&](float ux, float uy, float weight) {
        for (int i = 0; i < 16; i++) {
            float dot = CTX_RING.dirX[i] * ux + CTX_RING.dirY[i] * uy;
            if (dot > 0.0f) {
                float val = dot * std::sqrt(dot) * weight;
                if (val > interest[i]) interest[i] = val;
            }
        }
    };
    auto addDanger = [&](float ux, float uy, float sev, float minDot) {
        float span = 1.0f - minDot;
        for (int i = 0; i < 16; i++) {
            float dot = CTX_RING.dirX[i] * ux + CTX_RING.dirY[i] * uy;
            if (dot > minDot) {
                float val = ((dot - minDot) / span) * sev;
                if (val > danger[i]) danger[i] = val;
            }
        }
    };

    // Projectile hazard avoidance (tca < 0.7s)
    for (int i = 0; i < env.projCount; i++) {
        const Projectile& p = env.projs[i];
        if (!p.alive || p.sourceIdx == idx) continue;
        float rx = p.x - self.x;
        float ry = p.y - self.y;
        float dSq = rx * rx + ry * ry;
        if (dSq > 750.0f * 750.0f) continue;
        float rvx = p.vx - self.vx;
        float rvy = p.vy - self.vy;
        float vSq = rvx * rvx + rvy * rvy;
        if (vSq < 1e-3f) continue;
        float tca = -(rx * rvx + ry * rvy) / vSq;
        if (tca <= 0.0f || tca >= 0.7f) continue;
        float mx = rx + rvx * tca;
        float my = ry + rvy * tca;
        float avoidR = self.hull.hitRadius + 45.0f;
        float missSq = mx * mx + my * my;
        if (missSq >= avoidR * avoidR) continue;
        float invV = 1.0f / std::sqrt(vSq);
        float vux = rvx * invV, vuy = rvy * invV;
        float sev = 1.2f;
        addDanger(-vux, -vuy, sev, 0.35f);
        float jx = -mx, jy = -my;
        float jl = std::hypot(jx, jy);
        if (jl < 1.0f) { jx = -vuy; jy = vux; jl = 1.0f; }
        addDirInterest(jx / jl, jy / jl, 0.9f);
    }

    // Star corona & perimeter avoidance
    float rOrig = std::hypot(self.x, self.y);
    if (rOrig < 480.0f && rOrig > 1.0f) {
        addDanger(-self.x / rOrig, -self.y / rOrig, 1.8f, 0.05f);
        addDirInterest(self.x / rOrig, self.y / rOrig, 1.4f);
    } else if (rOrig > 3900.0f) {
        addDirInterest(-self.x / rOrig, -self.y / rOrig, 1.6f);
    }

    // Dogfight pass / broadside orbit steering (closer to real NovaJS `ai_steering.ts`)
    float desiredAng = leadAng;
    float baseStandoff = effRange * 0.65f;
    if (dist < 160.0f && !self.inBreakaway) {
        self.inBreakaway = true;
        self.breakawayUntil = env.timeMs + 1600.0f;
        self.orbitSign = -self.orbitSign;
    } else if (self.inBreakaway && (env.timeMs >= self.breakawayUntil || dist > baseStandoff * 0.95f)) {
        self.inBreakaway = false;
    }

    if (bcExpertMode) {
        // Pure dead-eye lead-aiming with gentle breakaway only at ultra-close (<110u)
        if (dist < 110.0f) {
            desiredAng = wrapAngle(toTargetAng + 1.8f);
        } else {
            desiredAng = leadAng;
        }
    } else if (self.inBreakaway) {
        desiredAng = wrapAngle(toTargetAng + self.orbitSign * 2.15f);
    } else if (!hasForwardGun) {
        // Broadside / turret warship: continuously orbit at standoff to dodge incoming fire!
        float radialBias = clampf((dist - baseStandoff) / 300.0f, -0.55f, 0.65f);
        desiredAng = wrapAngle(toTargetAng + self.orbitSign * (PI_F * 0.5f - radialBias));
    } else if (dist < baseStandoff * 0.78f) {
        desiredAng = wrapAngle(leadAng + self.orbitSign * 0.35f);
    }
    addDirInterest(std::sin(desiredAng), -std::cos(desiredAng), 1.0f);

    // Resolve best context heading with smooth circular neighbor blend (matches NovaJS `ai_steering.ts`)
    float netRing[16];
    int bestI = 0;
    float bestScore = -1e9f;
    for (int i = 0; i < 16; i++) {
        float sc = std::max(0.0f, interest[i] - danger[i] * 0.8f);
        netRing[i] = sc;
        if (sc > bestScore) { bestScore = sc; bestI = i; }
    }
    float finalAng = CTX_RING.angles[bestI];
    if (bestScore > 0.0f) {
        int prevI = (bestI + 15) & 15;
        int nextI = (bestI + 1) & 15;
        float wB = netRing[bestI];
        float wP = netRing[prevI] * 0.6f;
        float wN = netRing[nextI] * 0.6f;
        float sx = CTX_RING.dirX[bestI] * wB + CTX_RING.dirX[prevI] * wP + CTX_RING.dirX[nextI] * wN;
        float sy = CTX_RING.dirY[bestI] * wB + CTX_RING.dirY[prevI] * wP + CTX_RING.dirY[nextI] * wN;
        if (sx * sx + sy * sy > 1e-6f) finalAng = headingFromVec(sx, sy);
    } else {
        bestScore = -1e9f;
        for (int i = 0; i < 16; i++) {
            float sc = interest[i] * 0.25f - danger[i];
            if (sc > bestScore) { bestScore = sc; bestI = i; }
        }
        finalAng = CTX_RING.angles[bestI];
    }
    if (danger[bestI] < 0.08f && !self.inBreakaway) {
        finalAng = desiredAng;
    }

    float diff = wrapAngleDiff(self.rot, finalAng);
    float maxStepTurn = self.hull.turnRate * DT;
    outAct[0] = clampf(diff / std::max(0.05f, maxStepTurn), -1.0f, 1.0f);
    outAct[1] = (std::fabs(diff) < 1.1f && (dist > 130.0f || self.inBreakaway || !hasForwardGun)) ? 1.0f : 0.0f;
    outAct[2] = 0.0f;

    // Weapon fire discipline (matches `ShootAllWeaponsAI`)
    float leadDiff = std::fabs(wrapAngleDiff(self.rot, leadAng));
    float maxArc = bcExpertMode ? 0.22f : std::max(0.26f, std::min(0.32f, 28.0f / std::max(1.0f, dist)));
    bool canFirePrimary = dist <= effRange && (bcExpertMode ? (leadDiff <= maxArc) : (!hasForwardGun || leadDiff <= maxArc));
    bool canFireSec = dist <= 1100.0f && std::fabs(wrapAngleDiff(self.rot, toTargetAng)) <= 1.1f;
    outAct[3] = canFirePrimary ? 1.0f : 0.0f;
    outAct[4] = canFireSec ? 1.0f : 0.0f;
    outAct[5] = 0.0f;
}

void applyShipActionAndFire(Env& env, int idx, const float* act) {
    Ship& self = env.ships[idx];
    if (!self.alive) return;

    self.shotsFiredStep = 0;
    self.secFiredStep = 0;
    self.hitsLandedStep = 0;
    self.missedPrimaryStep = 0;
    self.missedSecondaryStep = 0;

    // Ensure primary targetIdx is nearest alive enemy
    int bestTgt = -1;
    float bestDSq = 1e30f;
    for (int i = 0; i < env.numShips; i++) {
        if (i == idx || !env.ships[i].alive) continue;
        float dx = env.ships[i].x - self.x;
        float dy = env.ships[i].y - self.y;
        float dSq = dx * dx + dy * dy;
        if (dSq < bestDSq) { bestDSq = dSq; bestTgt = i; }
    }
    self.targetIdx = bestTgt;

    float turn = clampf(act[0], -1.0f, 1.0f);
    bool thrust = act[1] >= 0.5f;
    bool brake = (act[2] >= 0.5f) && !thrust;
    bool firePrim = act[3] >= 0.5f;
    bool fireSec = act[4] >= 0.5f;

    // Movement integration (exact match to NovaJS `inertialControls` + `handleTurning`)
    float accelInput = 0.0f;
    if (brake) {
        float spSq = self.vx * self.vx + self.vy * self.vy;
        if (spSq > 1e-4f) {
            float retroAng = wrapAngle(std::atan2(self.vx, -self.vy) + PI_F);
            float diff = wrapAngleDiff(self.rot, retroAng);
            float maxTurn = self.hull.turnRate * DT;
            if (std::fabs(diff) <= maxTurn) self.rot = retroAng;
            else self.rot = wrapAngle(self.rot + (diff > 0 ? maxTurn : -maxTurn));
            float sp = std::sqrt(spSq);
            float nx = std::sin(self.rot);
            float ny = -std::cos(self.rot);
            float dotRetro = -(nx * self.vx + ny * self.vy) / sp;
            if (dotRetro > 0.7f && spSq > 25.0f) accelInput = 1.0f;
        }
    } else {
        float effTurn = std::fabs(turn) < 0.04f ? 0.0f : turn;
        if (effTurn != 0.0f) {
            self.rot = wrapAngle(self.rot + effTurn * self.hull.turnRate * DT);
        }
        accelInput = thrust ? 1.0f : 0.0f;
    }

    if (accelInput > 0.0f) {
        float dv = accelInput * self.hull.accel * DT;
        self.vx += std::sin(self.rot) * dv;
        self.vy -= std::cos(self.rot) * dv;
        float spSq = self.vx * self.vx + self.vy * self.vy;
        float maxV = self.hull.maxVel;
        if (spSq > maxV * maxV && maxV > 0.0f) {
            float ratio = maxV / std::sqrt(spSq);
            self.vx *= ratio;
            self.vy *= ratio;
        }
    }
    self.x += self.vx * DT;
    self.y += self.vy * DT;

    // Weapon firing (exact NovaJS shotsOwed cadence)
    for (int w = 0; w < self.hull.numWeapons; w++) {
        const WeaponSpec& wp = self.hull.weapons[w];
        float rate = DT_MS / std::max(50.0f, wp.reloadMs);
        self.shotsOwed[w] = std::min(1.0f, self.shotsOwed[w] + rate);

        bool want = wp.isSecondary ? fireSec : firePrim;
        if (!want || self.shotsOwed[w] < 0.999f) continue;
        if (wp.isSecondary && self.secondaryAmmo <= 0) continue;

        float fireAng = self.rot;
        if (wp.isTurret && bestTgt >= 0) {
            const Ship& tgt = env.ships[bestTgt];
            fireAng = leadAimAngle(self.x, self.y, self.vx, self.vy, tgt.x, tgt.y, tgt.vx, tgt.vy, wp.speed);
        }

        // Spawn `wp.count` simultaneous barrels (or combine damage on single projectile with slight spread if count>1)
        // To match NovaJS exact collision & bullet density, spawn each barrel cleanly!
        for (int c = 0; c < wp.count; c++) {
            if (env.projCount >= MAX_PROJS) break;
            Projectile& p = env.projs[env.projCount++];
            p.alive = true;
            p.sourceIdx = idx;
            p.targetIdx = bestTgt;
            p.x = self.x;
            p.y = self.y;
            p.prevX = self.x;
            p.prevY = self.y;
            p.rot = fireAng;
            p.ageMs = 0.0f;
            p.maxAgeMs = wp.durationMs;
            p.shieldDmg = wp.shieldDmg;
            p.armorDmg = wp.armorDmg;
            p.speed = wp.speed;
            p.turnRate = wp.turnRate;
            p.guided = wp.isGuided;
            p.isSecondary = wp.isSecondary;
            if (wp.isGuided) {
                p.vx = std::sin(fireAng) * wp.speed;
                p.vy = -std::cos(fireAng) * wp.speed;
            } else {
                p.vx = self.vx + std::sin(fireAng) * wp.speed;
                p.vy = self.vy - std::cos(fireAng) * wp.speed;
            }
            self.shotsFiredStep++;
            if (wp.isSecondary) {
                self.secFiredStep++;
                self.secondaryAmmo--;
            }
        }
        self.shotsOwed[w] -= 1.0f;
    }
}

void applyDamage(Ship& target, float shieldDmg, float armorDmg) {
    if (!target.alive) return;
    if (target.shield > 0.0f) {
        target.shield -= shieldDmg;
        if (target.shield > 0.0f) return;
        target.shield = 0.0f;
        return; // Matches NovaJS DamageSystem: shield absorbing hit blocks armor dmg on that hit
    }
    target.armor -= armorDmg;
    if (target.armor <= 0.0f) {
        target.armor = 0.0f;
        target.alive = false;
    }
}

// Swept segment-circle hit test (prevents tunneling at dt = 50ms)
bool segmentHitsCircle(float x0, float y0, float x1, float y1, float cx, float cy, float r) {
    float dx = x1 - x0;
    float dy = y1 - y0;
    float lenSq = dx * dx + dy * dy;
    float t = 0.0f;
    if (lenSq > 1e-6f) {
        t = clampf(((cx - x0) * dx + (cy - y0) * dy) / lenSq, 0.0f, 1.0f);
    }
    float px = x0 + t * dx - cx;
    float py = y0 + t * dy - cy;
    return (px * px + py * py) <= r * r;
}

void stepWorldPhysics(Env& env) {
    env.timeMs += DT_MS;

    // 1. Advance projectiles & collide
    int writeIdx = 0;
    for (int i = 0; i < env.projCount; i++) {
        Projectile p = env.projs[i];
        if (!p.alive) continue;
        p.ageMs += DT_MS;
        if (p.ageMs > p.maxAgeMs) {
            if (p.sourceIdx >= 0 && p.sourceIdx < env.numShips) {
                if (p.isSecondary) env.ships[p.sourceIdx].missedSecondaryStep++;
                else env.ships[p.sourceIdx].missedPrimaryStep++;
            }
            continue;
        }

        p.prevX = p.x;
        p.prevY = p.y;
        if (p.guided && p.targetIdx >= 0 && env.ships[p.targetIdx].alive) {
            const Ship& tgt = env.ships[p.targetIdx];
            float aim = leadAimAngle(p.x, p.y, p.vx, p.vy, tgt.x, tgt.y, tgt.vx, tgt.vy, p.speed);
            float diff = wrapAngleDiff(p.rot, aim);
            float maxT = p.turnRate * DT;
            if (std::fabs(diff) <= maxT) p.rot = aim;
            else p.rot = wrapAngle(p.rot + (diff > 0 ? maxT : -maxT));
            p.vx = std::sin(p.rot) * p.speed;
            p.vy = -std::cos(p.rot) * p.speed;
        }
        p.x += p.vx * DT;
        p.y += p.vy * DT;

        bool hit = false;
        for (int s = 0; s < env.numShips; s++) {
            if (s == p.sourceIdx || !env.ships[s].alive) continue;
            if (segmentHitsCircle(p.prevX, p.prevY, p.x, p.y, env.ships[s].x, env.ships[s].y, env.ships[s].hull.hitRadius)) {
                applyDamage(env.ships[s], p.shieldDmg, p.armorDmg);
                if (p.sourceIdx >= 0 && p.sourceIdx < env.numShips) {
                    env.ships[p.sourceIdx].hitsLandedStep++;
                }
                hit = true;
                break;
            }
        }
        if (!hit) {
            env.projs[writeIdx++] = p;
        }
    }
    env.projCount = writeIdx;

    // 2. Shield/armor recharge + Solar Corona heat hazard
    for (int s = 0; s < env.numShips; s++) {
        Ship& sh = env.ships[s];
        if (!sh.alive) continue;
        if (sh.shield < sh.hull.maxShield) {
            sh.shield = std::min(sh.hull.maxShield, sh.shield + sh.hull.shieldRecharge * DT);
        }
        if (sh.armor < sh.hull.maxArmor && sh.hull.armorRecharge > 0.0f) {
            sh.armor = std::min(sh.hull.maxArmor, sh.armor + sh.hull.armorRecharge * DT);
        }
        float rSq = sh.x * sh.x + sh.y * sh.y;
        if (rSq <= MEGA_STAR_CORONA_RADIUS * MEGA_STAR_CORONA_RADIUS) {
            float r = std::sqrt(rSq);
            float prox = clampf((MEGA_STAR_CORONA_RADIUS - r) / (MEGA_STAR_CORONA_RADIUS - MEGA_STAR_RADIUS), 0.0f, 1.0f);
            float dps = MEGA_STAR_HEAT_DPS * (0.35f + prox * 1.25f);
            float dmg = std::max(0.25f, dps * DT);
            applyDamage(sh, dmg, dmg * 0.85f);
        }
    }
}

struct DogfightBatch {
    int numEnvs = 0;
    int numThreads = 8;
    int leagueCount = 0;
    float heuristicProb = 1.0f;
    std::vector<Env> envs;
    MlpPolicy league[MAX_LEAGUE_SIZE];

    void resetEnv(int eIdx, int stage) {
        Env& env = envs[eIdx];
        env.stage = stage;
        env.stepCount = 0;
        env.timeMs = 10000.0f;
        env.stallTicks = 0;
        env.projCount = 0;
        env.totalDmgDealtNorm = 0.0f;
        env.totalDmgTakenNorm = 0.0f;

        env.numShips = (stage >= 3) ? 4 : 2;
        int baseTier = env.rng.randInt(8);
        bool withMissile = env.rng.nextFloat() < 0.35f;

        // Spawn center: Stage 3 includes close-to-star and near-perimeter engagements!
        float cAng = env.rng.uniform(0.0f, TWO_PI_F);
        float cRad;
        if (stage >= 3) {
            float roll = env.rng.nextFloat();
            if (roll < 0.30f) cRad = env.rng.uniform(560.0f, 950.0f);         // near solar corona
            else if (roll < 0.55f) cRad = env.rng.uniform(3500.0f, 4350.0f);  // near perimeter
            else cRad = env.rng.uniform(950.0f, 3500.0f);
        } else {
            cRad = env.rng.uniform(900.0f, 3200.0f);
        }
        float cx = std::cos(cAng) * cRad;
        float cy = std::sin(cAng) * cRad;
        float sep = env.rng.uniform(360.0f, 760.0f);
        float a0 = env.rng.uniform(0.0f, TWO_PI_F);

        for (int s = 0; s < env.numShips; s++) {
            Ship& sh = env.ships[s];
            sh = Ship{};
            sh.alive = true;
            int tier = baseTier;
            if (s > 0 && stage >= 2) {
                // Asymmetric tier spread (+/- 1 tier, occasionally +/- 2 so disengage_signal is meaningful!)
                float r = env.rng.nextFloat();
                int dt = 0;
                if (r < 0.25f) dt = -1;
                else if (r < 0.50f) dt = 1;
                else if (r < 0.60f) dt = 2;
                else if (r < 0.68f) dt = -2;
                tier = std::clamp(baseTier + dt, 0, 7);
            }
            if (stage == 1) {
                sh.hull = makeStage1GunHull(tier, &env.rng);
            } else {
                sh.hull = makeHullSpec(tier, withMissile, &env.rng);
            }
            sh.shield = sh.hull.maxShield;
            sh.armor = sh.hull.maxArmor;
            sh.energy = 1.0f;
            sh.secondaryAmmo = 8;
            for (int w = 0; w < MAX_WEAPONS_PER_SHIP; w++) sh.shotsOwed[w] = 1.0f;

            float ang = a0 + (s * TWO_PI_F) / env.numShips + env.rng.uniform(-0.25f, 0.25f);
            sh.x = cx + std::cos(ang) * sep * 0.5f;
            sh.y = cy + std::sin(ang) * sep * 0.5f;
            sh.vx = env.rng.uniform(-40.0f, 40.0f);
            sh.vy = env.rng.uniform(-40.0f, 40.0f);
            sh.rot = wrapAngle(headingFromVec(cx - sh.x, cy - sh.y) + env.rng.uniform(-1.2f, 1.2f));
            sh.orbitSign = (env.rng.nextU32() & 1) ? 1 : -1;

            if (s == 0) {
                sh.controller = -1; // RL learner
            } else {
                if (stage == 1 || leagueCount == 0 || env.rng.nextFloat() < heuristicProb) {
                    sh.controller = -2; // FollowAI heuristic
                } else {
                    sh.controller = env.rng.randInt(leagueCount); // Frozen self-play checkpoint
                }
            }
        }
        env.prevSelfHp = env.ships[0].shield + env.ships[0].armor;
        for (int s = 1; s < env.numShips; s++) {
            env.prevEnemyHp[s] = env.ships[s].shield + env.ships[s].armor;
        }
    }

    void stepOneEnv(int eIdx, const float* agentAct, float* outObs, float* outRew,
                    float* outDone, float* outWon, float* outDmgDealt, float* outDmgTaken) {
        Env& env = envs[eIdx];

        // Compute actions for all enemies BEFORE applying physics so simultaneous ticks are fair
        float enemyActs[MAX_SHIPS][ACT_DIM];
        float enemyObs[OBS_DIM];
        for (int s = 1; s < env.numShips; s++) {
            if (!env.ships[s].alive) continue;
            int ctrl = env.ships[s].controller;
            if (ctrl >= 0 && ctrl < leagueCount && league[ctrl].valid) {
                buildObsForShip(env, s, enemyObs);
                league[ctrl].eval(enemyObs, enemyActs[s]);
            } else {
                computeFollowAiAction(env, s, enemyActs[s]);
            }
        }

        // Apply actions & weapons for all ships
        applyShipActionAndFire(env, 0, agentAct);
        for (int s = 1; s < env.numShips; s++) {
            if (env.ships[s].alive) applyShipActionAndFire(env, s, enemyActs[s]);
        }

        stepWorldPhysics(env);
        env.stepCount++;

        // Reward calculation
        Ship& self = env.ships[0];
        float selfMaxHp = std::max(1.0f, self.hull.maxShield + self.hull.maxArmor);
        float curSelfHp = self.alive ? (std::max(0.0f, self.shield) + std::max(0.0f, self.armor)) : 0.0f;
        float hpLost = std::max(0.0f, env.prevSelfHp - curSelfHp);
        float dmgTakenNorm = hpLost / selfMaxHp;
        env.prevSelfHp = curSelfHp;

        float reward = -dmgTakenNorm;
        float dmgDealtNorm = 0.0f;
        int aliveEnemies = 0;
        float minEnemyDist = 1e9f;

        for (int s = 1; s < env.numShips; s++) {
            Ship& en = env.ships[s];
            float enMaxHp = std::max(1.0f, en.hull.maxShield + en.hull.maxArmor);
            float curEnHp = en.alive ? (std::max(0.0f, en.shield) + std::max(0.0f, en.armor)) : 0.0f;
            float dealt = std::max(0.0f, env.prevEnemyHp[s] - curEnHp);
            if (dealt > 0.0f) {
                float norm = dealt / enMaxHp;
                dmgDealtNorm += norm;
                reward += norm;
            }
            if (env.prevEnemyHp[s] > 0.0f && !en.alive) {
                reward += 2.0f; // kill bonus
            }
            env.prevEnemyHp[s] = curEnHp;
            if (en.alive) {
                aliveEnemies++;
                if (self.alive) {
                    float d = std::hypot(en.x - self.x, en.y - self.y);
                    if (d < minEnemyDist) minEnemyDist = d;
                }
            }
        }

        env.totalDmgDealtNorm += dmgDealtNorm;
        env.totalDmgTakenNorm += dmgTakenNorm;

        // True missed-shot penalty: only penalize projectiles that actually expire
        // without hitting any enemy (accurate shots pay zero penalty!)
        if (self.missedPrimaryStep > 0) {
            reward -= 0.002f * std::min(3, self.missedPrimaryStep);
        }
        if (self.missedSecondaryStep > 0) {
            reward -= 0.004f * self.missedSecondaryStep;
        }

        // Solar corona & outer perimeter penalties
        if (self.alive) {
            float rOrig = std::hypot(self.x, self.y);
            if (rOrig < MEGA_STAR_CORONA_RADIUS || rOrig > MEGA_SAFE_RADIUS) {
                reward -= 0.05f;
            }
            // Small shaping for disengage_signal head: teach it to fire when severely outmatched & low HP
            if (self.targetIdx >= 0) {
                const Ship& tgt = env.ships[self.targetIdx];
                float selfR = liveCombatRating(self.hull, self.shield, self.armor);
                float oppR = liveCombatRating(tgt.hull, tgt.shield, tgt.armor);
                float selfHpRatio = curSelfHp / selfMaxHp;
                bool outmatched = (oppR > selfR * 1.35f) || (selfHpRatio < 0.30f && oppR > selfR * 0.9f);
                float disSig = clampf(agentAct[5], 0.0f, 1.0f);
                float targetSig = outmatched ? 1.0f : 0.0f;
                reward -= 0.001f * (disSig - targetSig) * (disSig - targetSig);
            }
            // Stage 1 only: tiny dense lead-aim alignment shaping to bootstrap
            // precision nose aiming on fixed-gun hulls (turned OFF in Stage 2 & 3!)
            if (env.stage == 1 && self.targetIdx >= 0 && env.ships[self.targetIdx].alive) {
                const Ship& tgt = env.ships[self.targetIdx];
                float dx = tgt.x - self.x, dy = tgt.y - self.y;
                float dist = std::hypot(dx, dy);
                float shotSpd = self.hull.numWeapons > 0 ? self.hull.weapons[0].speed : 860.0f;
                float lAng = leadAimAngle(self.x, self.y, self.vx, self.vy, tgt.x, tgt.y, tgt.vx, tgt.vy, shotSpd);
                float aimCos = std::cos(wrapAngleDiff(self.rot, lAng));
                if (dist < 1050.0f) {
                    reward += 0.004f * aimCos;
                } else {
                    // Close distance when out of range
                    float toAng = headingFromVec(dx, dy);
                    reward += 0.003f * std::cos(wrapAngleDiff(self.rot, toAng));
                }
            }
            // Anti-stall penalty if >1000u from enemy with zero damage for >8s (160 ticks)
            if (dmgDealtNorm > 0.0f || minEnemyDist <= 1000.0f) {
                env.stallTicks = 0;
            } else {
                env.stallTicks++;
                if (env.stallTicks > 160) {
                    reward -= 0.01f;
                }
            }
        }

        bool done = false;
        float won = 0.0f;
        if (!self.alive) {
            reward -= 2.0f;
            done = true;
            won = 0.0f;
        } else if (aliveEnemies == 0) {
            done = true;
            won = 1.0f;
        } else if (env.stepCount >= MAX_EPISODE_STEPS) {
            done = true;
            won = (env.totalDmgDealtNorm > env.totalDmgTakenNorm + 0.05f) ? 1.0f : 0.0f;
        }

        *outRew = reward;
        *outDone = done ? 1.0f : 0.0f;
        *outWon = won;
        *outDmgDealt = dmgDealtNorm;
        *outDmgTaken = dmgTakenNorm;

        if (done) {
            resetEnv(eIdx, env.stage);
        }
        buildObsForShip(env, 0, outObs);
    }
};

} // namespace

extern "C" {

void* df_create(int numEnvs, int stage, uint64_t seed, int numThreads) {
    auto* batch = new DogfightBatch();
    batch->numEnvs = numEnvs;
    batch->numThreads = std::max(1, std::min(numThreads, numEnvs));
    batch->envs.resize(numEnvs);
    for (int i = 0; i < numEnvs; i++) {
        batch->envs[i].rng = Rng(seed + static_cast<uint64_t>(i + 1) * 0x9E3779B97F4A7C15ULL);
        batch->resetEnv(i, stage);
    }
    return batch;
}

void df_destroy(void* ptr) {
    delete static_cast<DogfightBatch*>(ptr);
}

void df_set_stage(void* ptr, int stage, float heuristicProb) {
    auto* batch = static_cast<DogfightBatch*>(ptr);
    batch->heuristicProb = heuristicProb;
    for (int i = 0; i < batch->numEnvs; i++) {
        batch->envs[i].stage = stage;
    }
}

void df_reset_all(void* ptr, int stage, float* outObs) {
    auto* batch = static_cast<DogfightBatch*>(ptr);
    for (int i = 0; i < batch->numEnvs; i++) {
        batch->resetEnv(i, stage);
        buildObsForShip(batch->envs[i], 0, outObs + i * OBS_DIM);
    }
}

void df_set_league_policy(void* ptr, int slot,
                          const float* w1, const float* b1,
                          const float* w2, const float* b2,
                          const float* w3, const float* b3) {
    auto* batch = static_cast<DogfightBatch*>(ptr);
    if (slot < 0 || slot >= MAX_LEAGUE_SIZE) return;
    MlpPolicy& p = batch->league[slot];
    std::memcpy(p.w1, w1, sizeof(p.w1));
    std::memcpy(p.b1, b1, sizeof(p.b1));
    std::memcpy(p.w2, w2, sizeof(p.w2));
    std::memcpy(p.b2, b2, sizeof(p.b2));
    std::memcpy(p.w3, w3, sizeof(p.w3));
    std::memcpy(p.b3, b3, sizeof(p.b3));
    p.valid = true;
    if (slot + 1 > batch->leagueCount) batch->leagueCount = slot + 1;
}

void df_step_batch(void* ptr, const float* actions,
                   float* outObs, float* outRew, float* outDone,
                   float* outWon, float* outDmgDealt, float* outDmgTaken) {
    auto* batch = static_cast<DogfightBatch*>(ptr);
    int N = batch->numEnvs;
    int T = batch->numThreads;
    if (T <= 1 || N < 64) {
        for (int i = 0; i < N; i++) {
            batch->stepOneEnv(i, actions + i * ACT_DIM, outObs + i * OBS_DIM,
                              outRew + i, outDone + i, outWon + i,
                              outDmgDealt + i, outDmgTaken + i);
        }
        return;
    }
    std::vector<std::thread> workers;
    workers.reserve(T);
    int chunk = (N + T - 1) / T;
    for (int t = 0; t < T; t++) {
        int start = t * chunk;
        int end = std::min(N, start + chunk);
        if (start >= end) break;
        workers.emplace_back([=, &batch]() {
            for (int i = start; i < end; i++) {
                batch->stepOneEnv(i, actions + i * ACT_DIM, outObs + i * OBS_DIM,
                                  outRew + i, outDone + i, outWon + i,
                                  outDmgDealt + i, outDmgTaken + i);
            }
        });
    }
    for (auto& th : workers) th.join();
}

// Collect exact (obs[N*40], act[N*6]) expert demonstrations from FollowAI across
// all 8 tiers (mix of fixed-gun, full loadout, 1v1, and 4-ship FFA near hazards)
// for instant 8-second BC warm-start before PPO + Self-Play RL!
void df_collect_expert_data(int totalSamples, uint64_t seed, float* outObs, float* outAct) {
    Env env{};
    env.rng = Rng(seed);
    int collected = 0;
    int epIdx = 0;
    while (collected < totalSamples) {
        int mode = epIdx % 3; // 0=gun-only 1v1, 1=full 1v1, 2=4-ship FFA
        int stage = (mode == 0) ? 1 : ((mode == 1) ? 2 : 3);
        env.stage = stage;
        env.stepCount = 0;
        env.timeMs = 10000.0f;
        env.projCount = 0;
        env.numShips = (stage >= 3) ? 4 : 2;
        int baseTier = env.rng.randInt(8);
        bool withMissile = env.rng.nextFloat() < 0.35f;
        float cAng = env.rng.uniform(0.0f, TWO_PI_F);
        float cRad = (stage >= 3 && env.rng.nextFloat() < 0.4f)
            ? (env.rng.nextFloat() < 0.5f ? env.rng.uniform(520.0f, 900.0f) : env.rng.uniform(3500.0f, 4350.0f))
            : env.rng.uniform(900.0f, 3200.0f);
        float cx = std::cos(cAng) * cRad, cy = std::sin(cAng) * cRad;
        float sep = env.rng.uniform(320.0f, 780.0f);
        float a0 = env.rng.uniform(0.0f, TWO_PI_F);
        for (int s = 0; s < env.numShips; s++) {
            Ship& sh = env.ships[s];
            sh = Ship{};
            sh.alive = true;
            int tier = (s > 0 && stage >= 2) ? std::clamp(baseTier + env.rng.randInt(3) - 1, 0, 7) : baseTier;
            sh.hull = (stage == 1) ? makeStage1GunHull(tier, &env.rng) : makeHullSpec(tier, withMissile, &env.rng);
            sh.shield = sh.hull.maxShield;
            sh.armor = sh.hull.maxArmor;
            sh.energy = 1.0f;
            sh.secondaryAmmo = 8;
            for (int w = 0; w < MAX_WEAPONS_PER_SHIP; w++) sh.shotsOwed[w] = 1.0f;
            float ang = a0 + (s * TWO_PI_F) / env.numShips;
            sh.x = cx + std::cos(ang) * sep * 0.5f;
            sh.y = cy + std::sin(ang) * sep * 0.5f;
            sh.vx = env.rng.uniform(-60.0f, 60.0f);
            sh.vy = env.rng.uniform(-60.0f, 60.0f);
            sh.rot = env.rng.uniform(-PI_F, PI_F);
            // Canonical orbit sign (+1) for ship 0 so BC never averages +1/-1 maneuvers!
            sh.orbitSign = (s == 0) ? 1 : ((env.rng.nextU32() & 1) ? 1 : -1);
        }
        for (int step = 0; step < 300 && collected < totalSamples; step++) {
            if (!env.ships[0].alive) break;
            int aliveEn = 0;
            for (int s = 1; s < env.numShips; s++) if (env.ships[s].alive) aliveEn++;
            if (aliveEn == 0) break;

            float acts[MAX_SHIPS][ACT_DIM];
            for (int s = 0; s < env.numShips; s++) {
                if (env.ships[s].alive) computeFollowAiAction(env, s, acts[s], s == 0);
            }
            // Record ship 0 observation & expert action
            buildObsForShip(env, 0, outObs + collected * OBS_DIM);
            // Set expert disengage label accurately
            const Ship& self = env.ships[0];
            if (self.targetIdx >= 0) {
                const Ship& tgt = env.ships[self.targetIdx];
                float selfR = liveCombatRating(self.hull, self.shield, self.armor);
                float oppR = liveCombatRating(tgt.hull, tgt.shield, tgt.armor);
                float hpR = (self.shield + self.armor) / std::max(1.0f, self.hull.maxShield + self.hull.maxArmor);
                acts[0][5] = ((oppR > selfR * 1.35f) || (hpR < 0.30f && oppR > selfR * 0.9f)) ? 1.0f : 0.0f;
            }
            std::memcpy(outAct + collected * ACT_DIM, acts[0], ACT_DIM * sizeof(float));
            collected++;

            for (int s = 0; s < env.numShips; s++) {
                if (env.ships[s].alive) applyShipActionAndFire(env, s, acts[s]);
            }
            stepWorldPhysics(env);
        }
        epIdx++;
    }
}

// Parity test helper: steps a single deterministic 1v1 kinematics + shot trajectory
void df_parity_step(int tier0, int tier1,
                    float* state0, // [x, y, vx, vy, rot, shield, armor]
                    float* state1, // [x, y, vx, vy, rot, shield, armor]
                    const float* act0, const float* act1,
                    int steps, float* outObs0) {
    Env env{};
    env.numShips = 2;
    env.timeMs = 10000.0f;
    env.ships[0].alive = true;
    env.ships[0].hull = makeHullSpec(tier0, false, nullptr);
    env.ships[0].x = state0[0]; env.ships[0].y = state0[1];
    env.ships[0].vx = state0[2]; env.ships[0].vy = state0[3];
    env.ships[0].rot = state0[4];
    env.ships[0].shield = state0[5]; env.ships[0].armor = state0[6];

    env.ships[1].alive = true;
    env.ships[1].hull = makeHullSpec(tier1, false, nullptr);
    env.ships[1].x = state1[0]; env.ships[1].y = state1[1];
    env.ships[1].vx = state1[2]; env.ships[1].vy = state1[3];
    env.ships[1].rot = state1[4];
    env.ships[1].shield = state1[5]; env.ships[1].armor = state1[6];

    for (int k = 0; k < steps; k++) {
        applyShipActionAndFire(env, 0, act0);
        applyShipActionAndFire(env, 1, act1);
        stepWorldPhysics(env);
    }

    state0[0] = env.ships[0].x; state0[1] = env.ships[0].y;
    state0[2] = env.ships[0].vx; state0[3] = env.ships[0].vy;
    state0[4] = env.ships[0].rot;
    state0[5] = env.ships[0].shield; state0[6] = env.ships[0].armor;

    state1[0] = env.ships[1].x; state1[1] = env.ships[1].y;
    state1[2] = env.ships[1].vx; state1[3] = env.ships[1].vy;
    state1[4] = env.ships[1].rot;
    state1[5] = env.ships[1].shield; state1[6] = env.ships[1].armor;

    if (outObs0) buildObsForShip(env, 0, outObs0);
}

} // extern "C"

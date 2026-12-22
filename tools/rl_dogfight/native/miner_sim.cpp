/**
 * Ultra-fast multi-threaded C++20 exact-physics simulator for NovaJS `ffa_mega`
 * Asteroid Mining & Ore Scooping (20 Hz, dt = 50ms).
 *
 * Mirrors:
 * - Exact NovaJS `inertialControls` Newtonian flight across hull tiers 0..7
 * - Drifting ringed-belt asteroids with exact `2.5x` arena mining bonus + seismic drill
 * - Shattering into 3–4 drifting ore chunks with `650ms` scatter delay
 * - Exact NovaJS damped radial magnetic tractor pull (`95 + tier*12` or `380u` upgraded)
 * - Exact hull pickup radius (`24..40u`)
 * - Solar corona heat zone (`< 340u`), perimeter (`> 4600u`), and optional roaming threat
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
constexpr float DT = 0.05f;
constexpr float DT_MS = 50.0f;

constexpr float MEGA_STAR_CORONA_RADIUS = 340.0f;
constexpr float MEGA_SAFE_RADIUS = 4600.0f;
constexpr float ORE_SCATTER_DELAY_MS = 650.0f;
constexpr float MAGNET_ACCEL = 220.0f;

constexpr int M_OBS_DIM = 28;
constexpr int M_ACT_DIM = 4;
constexpr int MAX_ASTEROIDS = 12;
constexpr int MAX_ORES = 32;
constexpr int MAX_PROJS = 32;
constexpr int MAX_EP_STEPS = 800; // 40 seconds at 20Hz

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

struct Asteroid {
    bool alive = false;
    float x = 0, y = 0, vx = 0, vy = 0;
    float hp = 36.0f, maxHp = 36.0f;
    float radius = 26.0f;
    float valueWeight = 2.0f; // 1 common, 2 industrial, 5 rare, 10 jackpot
};

struct Ore {
    bool alive = false;
    float x = 0, y = 0, vx = 0, vy = 0;
    float spawnedAtMs = 0.0f;
    float tons = 2.0f;
    float valueWeight = 2.0f;
};

struct Shot {
    bool alive = false;
    float x = 0, y = 0, prevX = 0, prevY = 0;
    float vx = 0, vy = 0;
    float ageMs = 0.0f, maxAgeMs = 1000.0f;
    float dmg = 65.0f; // includes 2.5x arena mining bonus
};

bool segmentHitsCircle(float x0, float y0, float x1, float y1, float cx, float cy, float r) {
    float dx = x1 - x0;
    float dy = y1 - y0;
    float lenSq = dx * dx + dy * dy;
    float t = lenSq > 1e-6f ? clampf(((cx - x0) * dx + (cy - y0) * dy) / lenSq, 0.0f, 1.0f) : 0.0f;
    float px = x0 + t * dx - cx;
    float py = y0 + t * dy - cy;
    return (px * px + py * py) <= r * r;
}

struct MinerEnv {
    Rng rng;
    int tier = 0;
    bool hasTractor = false;
    bool hasDrill = false;
    bool hasTurret = false;
    float maxVel = 345.0f;
    float accel = 290.0f;
    float turnRate = 3.4f;
    float pickupRadius = 24.0f;
    float magnetRadius = 95.0f;
    float reloadMs = 180.0f;
    float shotSpeed = 820.0f;
    float shotDurMs = 950.0f;
    float asteroidDmg = 65.0f; // (shield+armor) * 2.5 * (1+1.5*drill)

    float x = 0, y = 0, vx = 0, vy = 0, rot = 0;
    float shotsOwed = 1.0f;
    float cargoCap = 24.0f;
    float carriedTons = 0.0f;
    float timeMs = 10000.0f;
    int stepCount = 0;

    bool hasThreat = false;
    float tx = 0, ty = 0, tvx = 0, tvy = 0;

    Asteroid asteroids[MAX_ASTEROIDS];
    Ore ores[MAX_ORES];
    Shot shots[MAX_PROJS];
    int oreCount = 0;
    int shotCount = 0;

    float prevMinGoalDist = 500.0f;
    float epOreTons = 0.0f;
    float epRocksBroken = 0.0f;

    void spawnAsteroidAtSlot(int slot, float cx, float cy, float minDist, float maxDist) {
        Asteroid& a = asteroids[slot];
        a.alive = true;
        float ang = rng.uniform(0.0f, TWO_PI_F);
        float d = rng.uniform(minDist, maxDist);
        a.x = cx + std::cos(ang) * d;
        a.y = cy + std::sin(ang) * d;
        // Keep safely outside star corona and inside safe perimeter
        float rOrig = std::hypot(a.x, a.y);
        if (rOrig < 520.0f) {
            float oa = rOrig > 1.0f ? std::atan2(a.y, a.x) : ang;
            a.x = std::cos(oa) * 650.0f;
            a.y = std::sin(oa) * 650.0f;
        } else if (rOrig > 4200.0f) {
            a.x *= 3900.0f / rOrig;
            a.y *= 3900.0f / rOrig;
        }
        float driftAng = rng.uniform(0.0f, TWO_PI_F);
        float driftSpd = rng.uniform(22.0f, 65.0f);
        a.vx = std::cos(driftAng) * driftSpd;
        a.vy = std::sin(driftAng) * driftSpd;
        bool rare = (rng.nextFloat() < 0.35f);
        a.maxHp = rare ? 42.0f : 36.0f;
        a.hp = a.maxHp;
        a.radius = 27.0f;
        a.valueWeight = rare ? 5.0f : 2.0f;
    }

    void reset() {
        stepCount = 0;
        timeMs = 10000.0f;
        oreCount = 0;
        shotCount = 0;
        epOreTons = 0.0f;
        epRocksBroken = 0.0f;

        tier = rng.randInt(6); // T0..T5 miners (T6/7 are mostly turret capitals)
        hasTractor = (tier >= 1 && rng.nextFloat() < 0.45f);
        hasDrill = (tier >= 1 && rng.nextFloat() < 0.35f);
        hasTurret = (tier >= 2);
        maxVel = std::max(230.0f, 345.0f - tier * 14.0f + ((tier == 1 || tier == 2) ? 35.0f : 0.0f));
        accel = std::max(160.0f, 290.0f - tier * 16.0f);
        turnRate = std::max(1.5f, 3.4f - tier * 0.22f);
        if (rng.nextFloat() < 0.25f) { // simulate hyperthrusters outfit
            maxVel += 95.0f; accel += 140.0f; turnRate += 0.6f;
        }
        pickupRadius = tier >= 5 ? 38.0f : (tier >= 2 ? 30.0f : 24.0f);
        magnetRadius = hasTractor ? 380.0f : (95.0f + tier * 12.0f);
        cargoCap = 24.0f + tier * 6.0f;
        carriedTons = 0.0f;

        // Primary blaster specs by tier
        float sDmg = tier == 0 ? 14.0f : (tier <= 2 ? 22.0f : (tier == 3 ? 34.0f : 52.0f));
        float aDmg = tier == 0 ? 12.0f : (tier <= 2 ? 18.0f : (tier == 3 ? 28.0f : 48.0f));
        reloadMs = tier == 0 ? 180.0f : (tier <= 2 ? 160.0f : (tier == 3 ? 150.0f : 200.0f));
        shotSpeed = tier == 0 ? 820.0f : (tier <= 2 ? 860.0f : (tier == 3 ? 900.0f : 1020.0f));
        shotDurMs = tier == 0 ? 950.0f : (tier <= 2 ? 1050.0f : (tier == 3 ? 1150.0f : 1250.0f));
        float mult = 2.5f * (hasDrill ? 2.5f : 1.0f);
        asteroidDmg = (sDmg + aDmg) * mult;
        shotsOwed = 1.0f;

        // Spawn in one of the 3 rings (including near-star & near-perimeter exposure!)
        float rSpawn;
        float roll = rng.nextFloat();
        if (roll < 0.30f) rSpawn = rng.uniform(580.0f, 1300.0f);
        else if (roll < 0.70f) rSpawn = rng.uniform(1400.0f, 2900.0f);
        else rSpawn = rng.uniform(3000.0f, 4250.0f);
        float aSpawn = rng.uniform(0.0f, TWO_PI_F);
        x = std::cos(aSpawn) * rSpawn;
        y = std::sin(aSpawn) * rSpawn;
        vx = rng.uniform(-60.0f, 60.0f);
        vy = rng.uniform(-60.0f, 60.0f);
        rot = rng.uniform(-PI_F, PI_F);

        for (int i = 0; i < MAX_ASTEROIDS; i++) {
            spawnAsteroidAtSlot(i, x, y, i < 3 ? 160.0f : 350.0f, i < 3 ? 480.0f : 1100.0f);
        }

        // Occasionally spawn a roaming threat nearby so miner learns hazard awareness
        hasThreat = (rng.nextFloat() < 0.35f);
        if (hasThreat) {
            float ta = rng.uniform(0.0f, TWO_PI_F);
            float td = rng.uniform(450.0f, 950.0f);
            tx = x + std::cos(ta) * td;
            ty = y + std::sin(ta) * td;
            float tva = rng.uniform(0.0f, TWO_PI_F);
            float tv = rng.uniform(60.0f, 160.0f);
            tvx = std::cos(tva) * tv;
            tvy = std::sin(tva) * tv;
        }
        prevMinGoalDist = 500.0f;
    }

    int findNearestAsteroid() const {
        int best = -1;
        float bestDSq = 1e30f;
        for (int i = 0; i < MAX_ASTEROIDS; i++) {
            if (!asteroids[i].alive) continue;
            float dx = asteroids[i].x - x;
            float dy = asteroids[i].y - y;
            float dSq = dx * dx + dy * dy;
            if (dSq < bestDSq) { bestDSq = dSq; best = i; }
        }
        return best;
    }

    void findTop2Ores(int& o0, int& o1) const {
        o0 = -1; o1 = -1;
        float s0 = -1e9f, s1 = -1e9f;
        for (int i = 0; i < oreCount; i++) {
            const Ore& o = ores[i];
            if (!o.alive) continue;
            float dx = o.x - x;
            float dy = o.y - y;
            float dSq = dx * dx + dy * dy;
            if (dSq > 850.0f * 850.0f) continue;
            float dist = std::sqrt(dSq);
            bool ready = (timeMs - o.spawnedAtMs) >= ORE_SCATTER_DELAY_MS;
            float sc = (o.valueWeight * (ready ? 1.0f : 0.45f)) / (dist + 90.0f);
            if (sc > s0) {
                s1 = s0; o1 = o0;
                s0 = sc; o0 = i;
            } else if (sc > s1) {
                s1 = sc; o1 = i;
            }
        }
    }

    void buildObs(float* out) const {
        float sinT = std::sin(rot);
        float cosT = std::cos(rot);
        float invMaxV = 1.0f / std::max(80.0f, maxVel);

        out[0] = clampf((vx * cosT + vy * sinT) * invMaxV, -1.0f, 1.0f);
        out[1] = clampf((vx * sinT - vy * cosT) * invMaxV, -1.0f, 1.0f);
        out[2] = clampf(std::hypot(vx, vy) * invMaxV, 0.0f, 1.0f);
        out[3] = clampf(cargoCap > 0 ? (cargoCap - carriedTons) / cargoCap : 0.0f, 0.0f, 1.0f);
        out[4] = clampf(magnetRadius / 400.0f, 0.0f, 1.0f);
        out[5] = shotsOwed >= 0.99f ? 1.0f : 0.0f;

        int astIdx = findNearestAsteroid();
        if (astIdx >= 0) {
            const Asteroid& a = asteroids[astIdx];
            float dx = a.x - x, dy = a.y - y;
            float dist = std::hypot(dx, dy);
            float invDist = dist > 1e-4f ? (1.0f / dist) : 0.0f;
            float dvx = a.vx - vx, dvy = a.vy - vy;
            out[6] = dist > 1e-4f ? clampf((dx * cosT + dy * sinT) * invDist, -1.0f, 1.0f) : 0.0f;
            out[7] = dist > 1e-4f ? clampf((dx * sinT - dy * cosT) * invDist, -1.0f, 1.0f) : 1.0f;
            out[8] = clampf(dist / 900.0f, 0.0f, 1.0f);
            out[9] = clampf((dvx * cosT + dvy * sinT) / 300.0f, -1.0f, 1.0f);
            out[10] = clampf((dvx * sinT - dvy * cosT) / 300.0f, -1.0f, 1.0f);
            out[11] = clampf(a.hp / std::max(1.0f, a.maxHp), 0.0f, 1.0f);
        } else {
            out[6] = 0; out[7] = 0; out[8] = 1; out[9] = 0; out[10] = 0; out[11] = 0;
        }

        int o0, o1;
        findTop2Ores(o0, o1);
        auto writeOre = [&](int base, int idx) {
            if (idx >= 0) {
                const Ore& o = ores[idx];
                float dx = o.x - x, dy = o.y - y;
                float dvx = o.vx - vx, dvy = o.vy - vy;
                bool ready = (timeMs - o.spawnedAtMs) >= ORE_SCATTER_DELAY_MS;
                out[base + 0] = clampf((dx * cosT + dy * sinT) / 700.0f, -1.0f, 1.0f);
                out[base + 1] = clampf((dx * sinT - dy * cosT) / 700.0f, -1.0f, 1.0f);
                out[base + 2] = clampf((dvx * cosT + dvy * sinT) / 300.0f, -1.0f, 1.0f);
                out[base + 3] = clampf((dvx * sinT - dvy * cosT) / 300.0f, -1.0f, 1.0f);
                out[base + 4] = clampf((o.valueWeight / 10.0f) * (ready ? 1.0f : 0.35f), 0.0f, 1.0f);
            } else {
                for (int k = 0; k < 5; k++) out[base + k] = 0.0f;
            }
        };
        writeOre(12, o0);
        writeOre(17, o1);

        if (hasThreat) {
            float dx = tx - x, dy = ty - y;
            if (dx * dx + dy * dy <= 1000.0f * 1000.0f) {
                out[22] = clampf((dx * cosT + dy * sinT) / 1000.0f, -1.0f, 1.0f);
                out[23] = clampf((dx * sinT - dy * cosT) / 1000.0f, -1.0f, 1.0f);
            } else {
                out[22] = 0; out[23] = 0;
            }
        } else {
            out[22] = 0; out[23] = 0;
        }

        float rOrig = std::hypot(x, y);
        if (rOrig > 1e-4f) {
            float ux = -x / rOrig, uy = -y / rOrig;
            out[24] = clampf(ux * cosT + uy * sinT, -1.0f, 1.0f);
            out[25] = clampf(ux * sinT - uy * cosT, -1.0f, 1.0f);
        } else {
            out[24] = 0; out[25] = 1;
        }
        out[26] = clampf((900.0f - rOrig) / (900.0f - MEGA_STAR_CORONA_RADIUS), 0.0f, 1.0f);
        out[27] = clampf((rOrig - 3400.0f) / (MEGA_SAFE_RADIUS - 3400.0f), 0.0f, 1.0f);
    }

    void step(const float* act, float* outObs, float* outRew, float* outDone, float* outTons, float* outRocks) {
        float turn = clampf(act[0], -1.0f, 1.0f);
        bool thrust = act[1] >= 0.5f;
        bool brake = (act[2] >= 0.5f) && !thrust;
        bool fire = act[3] >= 0.5f;

        // 1. Ship kinematics
        float accelIn = 0.0f;
        if (brake) {
            float spSq = vx * vx + vy * vy;
            if (spSq > 1e-4f) {
                float retroAng = wrapAngle(std::atan2(vx, -vy) + PI_F);
                float diff = wrapAngleDiff(rot, retroAng);
                float maxT = turnRate * DT;
                if (std::fabs(diff) <= maxT) rot = retroAng;
                else rot = wrapAngle(rot + (diff > 0 ? maxT : -maxT));
                float sp = std::sqrt(spSq);
                float dotRetro = -(std::sin(rot) * vx + (-std::cos(rot)) * vy) / sp;
                if (dotRetro > 0.7f && spSq > 25.0f) accelIn = 1.0f;
            }
        } else {
            float effT = std::fabs(turn) < 0.04f ? 0.0f : turn;
            rot = wrapAngle(rot + effT * turnRate * DT);
            accelIn = thrust ? 1.0f : 0.0f;
        }
        if (accelIn > 0.0f) {
            vx += std::sin(rot) * accelIn * accel * DT;
            vy -= std::cos(rot) * accelIn * accel * DT;
            float spSq = vx * vx + vy * vy;
            if (spSq > maxVel * maxVel) {
                float ratio = maxVel / std::sqrt(spSq);
                vx *= ratio; vy *= ratio;
            }
        }
        x += vx * DT;
        y += vy * DT;

        // 2. Weapon firing
        shotsOwed = std::min(1.0f, shotsOwed + DT_MS / std::max(50.0f, reloadMs));
        int shotsFired = 0;
        if (fire && shotsOwed >= 0.999f && shotCount < MAX_PROJS) {
            Shot& s = shots[shotCount++];
            s.alive = true;
            s.x = x; s.y = y; s.prevX = x; s.prevY = y;
            s.vx = vx + std::sin(rot) * shotSpeed;
            s.vy = vy - std::cos(rot) * shotSpeed;
            s.ageMs = 0.0f;
            s.maxAgeMs = shotDurMs;
            s.dmg = asteroidDmg;
            shotsOwed -= 1.0f;
            shotsFired = 1;
        }

        // 3. Advance asteroids & threat
        timeMs += DT_MS;
        for (int i = 0; i < MAX_ASTEROIDS; i++) {
            if (!asteroids[i].alive) continue;
            asteroids[i].x += asteroids[i].vx * DT;
            asteroids[i].y += asteroids[i].vy * DT;
        }
        if (hasThreat) {
            tx += tvx * DT;
            ty += tvy * DT;
        }

        float reward = 0.0f;
        int hits = 0;

        // 4. Advance shots & collide with asteroids
        int wShot = 0;
        int missedShots = 0;
        for (int i = 0; i < shotCount; i++) {
            Shot s = shots[i];
            if (!s.alive) continue;
            s.ageMs += DT_MS;
            if (s.ageMs > s.maxAgeMs) {
                missedShots++;
                continue;
            }
            s.prevX = s.x; s.prevY = s.y;
            s.x += s.vx * DT; s.y += s.vy * DT;

            bool hit = false;
            for (int aIdx = 0; aIdx < MAX_ASTEROIDS; aIdx++) {
                Asteroid& a = asteroids[aIdx];
                if (!a.alive) continue;
                if (segmentHitsCircle(s.prevX, s.prevY, s.x, s.y, a.x, a.y, a.radius)) {
                    float prevHp = a.hp;
                    a.hp -= s.dmg;
                    hits++;
                    float dmgFrac = std::min(prevHp, s.dmg) / std::max(1.0f, a.maxHp);
                    reward += 0.45f * dmgFrac;
                    if (a.hp <= 0.0f) {
                        reward += 1.0f;
                        epRocksBroken += 1.0f;
                        // Spawn 3 ore chunks scattering outward!
                        int chunks = 3;
                        for (int c = 0; c < chunks && oreCount < MAX_ORES; c++) {
                            Ore& o = ores[oreCount++];
                            o.alive = true;
                            float oa = (c * TWO_PI_F / chunks) + rng.uniform(-0.4f, 0.4f);
                            float osp = rng.uniform(18.0f, 38.0f);
                            o.x = a.x + std::cos(oa) * 14.0f;
                            o.y = a.y + std::sin(oa) * 14.0f;
                            o.vx = a.vx * 0.4f + std::cos(oa) * osp;
                            o.vy = a.vy * 0.4f + std::sin(oa) * osp;
                            o.spawnedAtMs = timeMs;
                            o.tons = 2.0f;
                            o.valueWeight = a.valueWeight;
                        }
                        // Respawn fresh asteroid in belt
                        spawnAsteroidAtSlot(aIdx, x, y, 240.0f, 820.0f);
                    }
                    hit = true;
                    break;
                }
            }
            if (!hit) shots[wShot++] = s;
        }
        shotCount = wShot;

        if (missedShots > 0) {
            reward -= 0.002f * missedShots;
        }
        (void)shotsFired;
        (void)hits;

        // 5. Advance ores, apply exact NovaJS damped radial tractor pull & pickup
        int wOre = 0;
        float pickupSq = pickupRadius * pickupRadius;
        float magnetSq = magnetRadius * magnetRadius;
        for (int i = 0; i < oreCount; i++) {
            Ore o = ores[i];
            if (!o.alive) continue;
            o.x += o.vx * DT;
            o.y += o.vy * DT;

            if (timeMs - o.spawnedAtMs >= ORE_SCATTER_DELAY_MS && carriedTons < cargoCap) {
                float toShipX = x - o.x;
                float toShipY = y - o.y;
                float dSq = toShipX * toShipX + toShipY * toShipY;
                if (dSq <= pickupSq) {
                    float scooped = std::min(o.tons, cargoCap - carriedTons);
                    carriedTons += scooped;
                    epOreTons += scooped;
                    // Reward scooping strongly, scaled by ore rarity value!
                    reward += 1.6f * (0.6f + 0.25f * o.valueWeight);
                    continue; // consumed
                }
                if (dSq <= magnetSq && dSq > 1e-4f) {
                    float dist = std::sqrt(dSq);
                    float dirX = toShipX / dist;
                    float dirY = toShipY / dist;
                    float span = std::max(1.0f, magnetRadius - pickupRadius);
                    float closeness = 1.0f - clampf((dist - pickupRadius) / span, 0.0f, 1.0f);
                    float radialAccel = MAGNET_ACCEL * (1.0f + closeness * 2.2f);
                    float relVx = o.vx - vx;
                    float relVy = o.vy - vy;
                    float radSpd = relVx * dirX + relVy * dirY;
                    float tangX = relVx - dirX * radSpd;
                    float tangY = relVy - dirY * radSpd;
                    float tangDamp = std::min(0.45f, (0.08f + closeness * 0.28f) * (DT / 0.016f));
                    float nRelX = relVx - tangX * tangDamp + dirX * (radialAccel * DT);
                    float nRelY = relVy - tangY * tangDamp + dirY * (radialAccel * DT);
                    float nLen = std::hypot(nRelX, nRelY);
                    float sc = nLen > 240.0f ? (240.0f / nLen) : 1.0f;
                    o.vx = vx + nRelX * sc;
                    o.vy = vy + nRelY * sc;
                }
            }
            ores[wOre++] = o;
        }
        oreCount = wOre;

        // 6. Progress shaping toward active goal (ore if available, else nearest asteroid)
        int o0, o1;
        findTop2Ores(o0, o1);
        float goalDist = 900.0f;
        if (o0 >= 0) {
            goalDist = std::hypot(ores[o0].x - x, ores[o0].y - y);
        } else {
            int aIdx = findNearestAsteroid();
            if (aIdx >= 0) {
                goalDist = std::max(0.0f, std::hypot(asteroids[aIdx].x - x, asteroids[aIdx].y - y) - 180.0f);
            }
        }
        float deltaDist = prevMinGoalDist - goalDist;
        reward += clampf(deltaDist * 0.0015f, -0.02f, 0.03f);
        prevMinGoalDist = goalDist;

        // 7. Hazard penalties (solar corona, perimeter, too close to threat)
        float rOrig = std::hypot(x, y);
        if (rOrig < MEGA_STAR_CORONA_RADIUS || rOrig > MEGA_SAFE_RADIUS) {
            reward -= 0.08f;
        }
        if (hasThreat) {
            float td = std::hypot(tx - x, ty - y);
            if (td < 320.0f) {
                reward -= 0.04f * (1.0f - td / 320.0f);
            }
        }

        stepCount++;
        bool done = (stepCount >= MAX_EP_STEPS) || (carriedTons >= cargoCap);
        if (carriedTons >= cargoCap) {
            reward += 3.0f; // Filled cargo hold cleanly!
        }

        *outRew = reward;
        *outDone = done ? 1.0f : 0.0f;
        *outTons = epOreTons;
        *outRocks = epRocksBroken;
        if (done) reset();
        buildObs(outObs);
    }
};

struct MinerBatch {
    int numEnvs = 0;
    int numThreads = 8;
    std::vector<MinerEnv> envs;
};

} // namespace

extern "C" {

void* miner_create(int numEnvs, uint64_t seed, int numThreads) {
    auto* b = new MinerBatch();
    b->numEnvs = numEnvs;
    b->numThreads = std::max(1, std::min(numThreads, numEnvs));
    b->envs.resize(numEnvs);
    for (int i = 0; i < numEnvs; i++) {
        b->envs[i].rng = Rng(seed + static_cast<uint64_t>(i + 1) * 0x9E3779B97F4A7C15ULL);
        b->envs[i].reset();
    }
    return b;
}

void miner_destroy(void* ptr) {
    delete static_cast<MinerBatch*>(ptr);
}

void miner_reset_all(void* ptr, float* outObs) {
    auto* b = static_cast<MinerBatch*>(ptr);
    for (int i = 0; i < b->numEnvs; i++) {
        b->envs[i].reset();
        b->envs[i].buildObs(outObs + i * M_OBS_DIM);
    }
}

void miner_step_batch(void* ptr, const float* actions,
                      float* outObs, float* outRew, float* outDone,
                      float* outTons, float* outRocks) {
    auto* b = static_cast<MinerBatch*>(ptr);
    int N = b->numEnvs;
    int T = b->numThreads;
    if (T <= 1 || N < 64) {
        for (int i = 0; i < N; i++) {
            b->envs[i].step(actions + i * M_ACT_DIM, outObs + i * M_OBS_DIM,
                            outRew + i, outDone + i, outTons + i, outRocks + i);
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
        workers.emplace_back([=, &b]() {
            for (int i = start; i < end; i++) {
                b->envs[i].step(actions + i * M_ACT_DIM, outObs + i * M_OBS_DIM,
                                outRew + i, outDone + i, outTons + i, outRocks + i);
            }
        });
    }
    for (auto& th : workers) th.join();
}

} // extern "C"

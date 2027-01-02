/*
 * Ultra-fast Native C99 AVX2 + FMA3 + Hardware POPCNT inference engine for
 * NovaJS Unified Pure-BitNet (`unified_ffa_w1a1_v1`, v14/v22/v23).
 *
 * Compiled on training host with:
 *   gcc -O3 -march=native -mavx2 -mfma -mpopcnt -ffast-math -shared -fPIC \
 *       -o tools/rl_dogfight/runs/libnova_bitnet.so tools/rl_dogfight/native_bitnet.c -lm
 *
 * Runs the ENTIRE `evalUnifiedFlightPolicy` forward pass (CoreEnc + 5 Attention
 * Sets + Circular Radar Conv + up to 4 W1A1 1-bit residual blocks via 64-bit
 * XNOR+POPCNT + Post-Centered RMSNorm + Softcap + FullAttnRes + TargetPointer
 * + 20 Hz Dual-Router Soft-MoE + FlightHead) in a single FFI call (~12-18 us
 * per bot vs ~220 us in JS+WASM128 -> ~12-15x faster!).
 *
 * Strictly training/server-side optional accelerator; browser/production always
 * keeps the exact WASM SIMD128 fallback.
 */

#include <math.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#if defined(__AVX2__)
#include <immintrin.h>
#endif

#define ATTN_H 16
#define MAX_SHIPS 4
#define SHIP_DIM 12
#define MAX_PROJS 6
#define PROJ_DIM 6
#define MAX_ASTS 6
#define AST_DIM 8
#define MAX_ORES 6
#define ORE_DIM 6
#define RADAR_SECTORS 16
#define RADAR_CH 3
#define RADAR_OUT_CH 8
#define CORE_EMB_DIM 64
#define INTENT_DIM 5
#define MAX_RES_H 1024
#define MAX_GRU_H 64
#define MAX_TRUNK_IN 512

typedef struct {
    int32_t obs_dim;
    int32_t core_dim;
    int32_t act_dim;
    int32_t max_planets;
    int32_t planet_dim;
    int32_t trunk_in;
    int32_t res_h;
    int32_t gru_dim;
    int32_t rnn_is_none;
    int32_t signed_enc;
    int32_t post_center_norm;
    float inv_softcap;
    int32_t has_attn_res;
    int32_t attn_res_sites;
    int32_t has_dual_router;
    float inv_router_tau;
    int32_t has_target_pointer;
    int32_t has_fc2c;
    int32_t has_fc2d;
    int32_t has_z_bias;
    int32_t has_int_flight_bias;

    int32_t ship_cnt_off;
    int32_t proj_cnt_off;
    int32_t ast_cnt_off;
    int32_t ore_cnt_off;
    int32_t planet_cnt_off;
    int32_t radar_off;

    // Pointers to owned copies of weights (aligned for AVX2)
    float *core_enc_w, *core_enc_b;
    float *s1, *sb1, *s2, *sb2, *sa, *sab;
    float *p1, *pb1, *p2, *pb2, *pa, *pab;
    float *a1, *ab1, *a2, *ab2, *aa;
    float aab;
    float *o1, *ob1, *o2, *ob2, *oa;
    float oab;
    float *pl1, *plb1, *pl2, *plb2, *pla;
    float plab;
    float *rad_w, *rad_b;
    float *z_bias;

    // Packed 1-bit weights (uint32 arrays) + 1D scales/biases
    uint32_t *w1_bin, *wgi_bin, *w2_bin, *wg_bin, *w2b_bin, *w2c_bin, *w2d_bin;
    float *w1_alpha, *b1;
    float *wgi_alpha, *bgi;
    float *wgh, *bgh;
    float *w2_alpha, *b2;
    float *wg_alpha;
    float *w2b_alpha, *b2b;
    float *w2c_alpha, *b2c;
    float *w2d_alpha, *b2d;

    // Precomputed fc_g(zeros) constant bias when rnn_is_none == 1
    float *fcg_zero_bias;

    float *attn_res_q, *attn_res_b;
    float *wnav_h, *wnav_g, *wnav_core, *bnav;
    float *wtac_h, *wtac_g, *wtac_core, *btac;
    float *wtgt_qg, *wtgt_qe, *wtgt_none;
    float btgt_none;

    float *w_flight, *b_flight, *w_gout, *w_skip, *w_int_flight_bias;
} NativeUnifiedModel;

static inline float *alloc_copy_f32(const float *src, size_t n) {
    if (!src || n == 0) return NULL;
    size_t bytes = ((n * sizeof(float) + 31) & ~(size_t)31);
    float *dst = (float *)aligned_alloc(32, bytes);
    if (!dst) return NULL;
    memset(dst, 0, bytes);
    memcpy(dst, src, n * sizeof(float));
    return dst;
}

static inline uint32_t *alloc_copy_u32(const uint32_t *src, size_t n) {
    if (!src || n == 0) return NULL;
    // Pad to even number of uint32s per allocation so 64-bit loads are always in-bounds
    size_t bytes = ((n * sizeof(uint32_t) + 63) & ~(size_t)63);
    uint32_t *dst = (uint32_t *)aligned_alloc(32, bytes);
    if (!dst) return NULL;
    memset(dst, 0, bytes);
    memcpy(dst, src, n * sizeof(uint32_t));
    return dst;
}

static inline float fast_sigmoid(float x) {
    if (x >= 40.0f) return 1.0f;
    if (x <= -40.0f) return 4.248354e-18f;
    return 1.0f / (1.0f + expf(-x));
}

static inline float fast_silu(float x) {
    return x * fast_sigmoid(x);
}

#if defined(__AVX2__)
/* Fast 8-wide AVX2 expf(x) via Cephes range reduction + degree-5 polynomial (< 3e-7 rel err). */
static inline __m256 fast_exp256_ps(__m256 x) {
    const __m256 lo = _mm256_set1_ps(-88.0f);
    const __m256 hi = _mm256_set1_ps(88.0f);
    x = _mm256_min_ps(_mm256_max_ps(x, lo), hi);
    const __m256 log2e = _mm256_set1_ps(1.44269504088896341f);
    const __m256 ln2_hi = _mm256_set1_ps(0.693359375f);
    const __m256 ln2_lo = _mm256_set1_ps(-2.12194440e-4f);
    __m256 fx = _mm256_round_ps(_mm256_mul_ps(x, log2e), _MM_FROUND_TO_NEAREST_INT | _MM_FROUND_NO_EXC);
    __m256 r = _mm256_fnmadd_ps(fx, ln2_hi, x);
    r = _mm256_fnmadd_ps(fx, ln2_lo, r);
    // Degree-5 minimax polynomial for exp(r) on [-ln2/2, ln2/2]
    __m256 p = _mm256_set1_ps(1.9875691500e-4f);
    p = _mm256_fmadd_ps(p, r, _mm256_set1_ps(1.3981999507e-3f));
    p = _mm256_fmadd_ps(p, r, _mm256_set1_ps(8.3334519073e-3f));
    p = _mm256_fmadd_ps(p, r, _mm256_set1_ps(4.1665795894e-2f));
    p = _mm256_fmadd_ps(p, r, _mm256_set1_ps(1.6666665459e-1f));
    p = _mm256_fmadd_ps(p, r, _mm256_set1_ps(5.0000001201e-1f));
    p = _mm256_fmadd_ps(p, _mm256_mul_ps(r, r), _mm256_add_ps(r, _mm256_set1_ps(1.0f)));
    __m256i emm0 = _mm256_add_epi32(_mm256_cvtps_epi32(fx), _mm256_set1_epi32(127));
    __m256 pow2n = _mm256_castsi256_ps(_mm256_slli_epi32(emm0, 23));
    return _mm256_mul_ps(p, pow2n);
}

static inline float hsum256_ps(__m256 v) {
    __m128 hi = _mm256_extractf128_ps(v, 1);
    __m128 lo = _mm256_castps256_ps128(v);
    __m128 s = _mm_add_ps(lo, hi);
    s = _mm_hadd_ps(s, s);
    s = _mm_hadd_ps(s, s);
    return _mm_cvtss_f32(s);
}
#endif

static inline float dot_f32(const float * __restrict__ a, const float * __restrict__ b, int n) {
#if defined(__AVX2__)
    __m256 acc0 = _mm256_setzero_ps();
    __m256 acc1 = _mm256_setzero_ps();
    int i = 0;
    for (; i <= n - 16; i += 16) {
        acc0 = _mm256_fmadd_ps(_mm256_loadu_ps(a + i), _mm256_loadu_ps(b + i), acc0);
        acc1 = _mm256_fmadd_ps(_mm256_loadu_ps(a + i + 8), _mm256_loadu_ps(b + i + 8), acc1);
    }
    acc0 = _mm256_add_ps(acc0, acc1);
    for (; i <= n - 8; i += 8) {
        acc0 = _mm256_fmadd_ps(_mm256_loadu_ps(a + i), _mm256_loadu_ps(b + i), acc0);
    }
    __m128 hi = _mm256_extractf128_ps(acc0, 1);
    __m128 lo = _mm256_castps256_ps128(acc0);
    __m128 s = _mm_add_ps(lo, hi);
    s = _mm_hadd_ps(s, s);
    s = _mm_hadd_ps(s, s);
    float sum = _mm_cvtss_f32(s);
    for (; i < n; i++) sum += a[i] * b[i];
    return sum;
#else
    float sum = 0.0f;
    for (int i = 0; i < n; i++) sum += a[i] * b[i];
    return sum;
#endif
}

static inline void pack_sign_bits(const float * __restrict__ src, int len, uint32_t * __restrict__ dst) {
    int words = (len + 31) >> 5;
    for (int w = 0; w < words; w++) {
        int base = w << 5;
        int end = base + 32 < len ? base + 32 : len;
        uint32_t mask = 0;
#if defined(__AVX2__)
        if (end - base == 32) {
            __m256 z = _mm256_setzero_ps();
            uint32_t m0 = (uint32_t)_mm256_movemask_ps(_mm256_cmp_ps(_mm256_loadu_ps(src + base), z, _CMP_GE_OQ));
            uint32_t m1 = (uint32_t)_mm256_movemask_ps(_mm256_cmp_ps(_mm256_loadu_ps(src + base + 8), z, _CMP_GE_OQ));
            uint32_t m2 = (uint32_t)_mm256_movemask_ps(_mm256_cmp_ps(_mm256_loadu_ps(src + base + 16), z, _CMP_GE_OQ));
            uint32_t m3 = (uint32_t)_mm256_movemask_ps(_mm256_cmp_ps(_mm256_loadu_ps(src + base + 24), z, _CMP_GE_OQ));
            mask = m0 | (m1 << 8) | (m2 << 16) | (m3 << 24);
        } else
#endif
        {
            for (int i = base; i < end; i++) {
                if (src[i] >= 0.0f) mask |= (1u << (i - base));
            }
        }
        dst[w] = mask;
    }
}

static inline void run_bin_layer(
    const uint32_t * __restrict__ w_bin,
    const float * __restrict__ alpha,
    const float * __restrict__ bias,
    const uint32_t * __restrict__ x_pack,
    int rows,
    int cols,
    float * __restrict__ out,
    int add_to_out
) {
    int words = (cols + 31) >> 5;
    uint32_t last_mask = (cols & 31) == 0 ? 0xFFFFFFFFu : ((1u << (cols & 31)) - 1u);
    int full_u64 = (cols & 63) == 0 ? (cols >> 6) : 0;

    if (full_u64 > 0) {
        const uint64_t *x64 = (const uint64_t *)x_pack;
        int r = 0;
        for (; r <= rows - 4; r += 4) {
            const uint64_t *w0 = (const uint64_t *)(w_bin + r * words);
            const uint64_t *w1 = (const uint64_t *)(w_bin + (r + 1) * words);
            const uint64_t *w2 = (const uint64_t *)(w_bin + (r + 2) * words);
            const uint64_t *w3 = (const uint64_t *)(w_bin + (r + 3) * words);
            int a0 = 0, a1 = 0, a2 = 0, a3 = 0;
            for (int w = 0; w < full_u64; w++) {
                uint64_t xv = x64[w];
                a0 += __builtin_popcountll(~(w0[w] ^ xv));
                a1 += __builtin_popcountll(~(w1[w] ^ xv));
                a2 += __builtin_popcountll(~(w2[w] ^ xv));
                a3 += __builtin_popcountll(~(w3[w] ^ xv));
            }
            float v0 = (float)((a0 << 1) - cols) * alpha[r] + (bias ? bias[r] : 0.0f);
            float v1 = (float)((a1 << 1) - cols) * alpha[r + 1] + (bias ? bias[r + 1] : 0.0f);
            float v2 = (float)((a2 << 1) - cols) * alpha[r + 2] + (bias ? bias[r + 2] : 0.0f);
            float v3 = (float)((a3 << 1) - cols) * alpha[r + 3] + (bias ? bias[r + 3] : 0.0f);
            if (add_to_out) {
                out[r] += v0; out[r + 1] += v1; out[r + 2] += v2; out[r + 3] += v3;
            } else {
                out[r] = v0; out[r + 1] = v1; out[r + 2] = v2; out[r + 3] = v3;
            }
        }
        for (; r < rows; r++) {
            const uint64_t *w64 = (const uint64_t *)(w_bin + r * words);
            int acc = 0;
            for (int w = 0; w < full_u64; w++) {
                acc += __builtin_popcountll(~(w64[w] ^ x64[w]));
            }
            float val = (float)((acc << 1) - cols) * alpha[r] + (bias ? bias[r] : 0.0f);
            out[r] = add_to_out ? (out[r] + val) : val;
        }
        return;
    }

    int r = 0;
    for (; r <= rows - 4; r += 4) {
        const uint32_t *w0 = w_bin + r * words;
        const uint32_t *w1 = w_bin + (r + 1) * words;
        const uint32_t *w2 = w_bin + (r + 2) * words;
        const uint32_t *w3 = w_bin + (r + 3) * words;
        int a0 = 0, a1 = 0, a2 = 0, a3 = 0;
        int w = 0;
        for (; w < words - 1; w++) {
            uint32_t xv = x_pack[w];
            a0 += __builtin_popcount(~(w0[w] ^ xv));
            a1 += __builtin_popcount(~(w1[w] ^ xv));
            a2 += __builtin_popcount(~(w2[w] ^ xv));
            a3 += __builtin_popcount(~(w3[w] ^ xv));
        }
        uint32_t xv = x_pack[w];
        a0 += __builtin_popcount(~(w0[w] ^ xv) & last_mask);
        a1 += __builtin_popcount(~(w1[w] ^ xv) & last_mask);
        a2 += __builtin_popcount(~(w2[w] ^ xv) & last_mask);
        a3 += __builtin_popcount(~(w3[w] ^ xv) & last_mask);
        float v0 = (float)((a0 << 1) - cols) * alpha[r] + (bias ? bias[r] : 0.0f);
        float v1 = (float)((a1 << 1) - cols) * alpha[r + 1] + (bias ? bias[r + 1] : 0.0f);
        float v2 = (float)((a2 << 1) - cols) * alpha[r + 2] + (bias ? bias[r + 2] : 0.0f);
        float v3 = (float)((a3 << 1) - cols) * alpha[r + 3] + (bias ? bias[r + 3] : 0.0f);
        if (add_to_out) {
            out[r] += v0; out[r + 1] += v1; out[r + 2] += v2; out[r + 3] += v3;
        } else {
            out[r] = v0; out[r + 1] = v1; out[r + 2] = v2; out[r + 3] = v3;
        }
    }
    for (; r < rows; r++) {
        const uint32_t *wr = w_bin + r * words;
        int acc = 0;
        int w = 0;
        for (; w < words - 1; w++) {
            acc += __builtin_popcount(~(wr[w] ^ x_pack[w]));
        }
        acc += __builtin_popcount(~(wr[w] ^ x_pack[w]) & last_mask);
        float val = (float)((acc << 1) - cols) * alpha[r] + (bias ? bias[r] : 0.0f);
        out[r] = add_to_out ? (out[r] + val) : val;
    }
}

static inline void centered_rms_norm_silu_inplace(float * __restrict__ buf, int len) {
#if defined(__AVX2__)
    __m256 vsum = _mm256_setzero_ps();
    int i = 0;
    for (; i <= len - 8; i += 8) vsum = _mm256_add_ps(vsum, _mm256_loadu_ps(buf + i));
    float mean = hsum256_ps(vsum);
    for (; i < len; i++) mean += buf[i];
    mean /= (float)len;
    __m256 vmean = _mm256_set1_ps(mean);
    __m256 vsq = _mm256_setzero_ps();
    i = 0;
    for (; i <= len - 8; i += 8) {
        __m256 d = _mm256_sub_ps(_mm256_loadu_ps(buf + i), vmean);
        _mm256_storeu_ps(buf + i, d);
        vsq = _mm256_fmadd_ps(d, d, vsq);
    }
    float sq = hsum256_ps(vsq);
    for (; i < len; i++) {
        float d = buf[i] - mean;
        buf[i] = d;
        sq += d * d;
    }
    float inv_rms = 1.0f / sqrtf(sq / (float)len + 1e-5f);
    __m256 vir = _mm256_set1_ps(inv_rms);
    __m256 vone = _mm256_set1_ps(1.0f);
    __m256 vneg0 = _mm256_set1_ps(-0.0f);
    i = 0;
    for (; i <= len - 8; i += 8) {
        __m256 x = _mm256_mul_ps(_mm256_loadu_ps(buf + i), vir);
        __m256 ex = fast_exp256_ps(_mm256_xor_ps(x, vneg0));
        _mm256_storeu_ps(buf + i, _mm256_div_ps(x, _mm256_add_ps(vone, ex)));
    }
    for (; i < len; i++) buf[i] = fast_silu(buf[i] * inv_rms);
#else
    float mean = 0.0f;
    for (int i = 0; i < len; i++) mean += buf[i];
    mean /= (float)len;
    float sq = 0.0f;
    for (int i = 0; i < len; i++) {
        float d = buf[i] - mean;
        buf[i] = d;
        sq += d * d;
    }
    float inv_rms = 1.0f / sqrtf(sq / (float)len + 1e-5f);
    for (int i = 0; i < len; i++) {
        buf[i] = fast_silu(buf[i] * inv_rms);
    }
#endif
}

static inline void post_centered_rms_norm_silu_inplace(float * __restrict__ buf, int len, float inv_softcap) {
#if defined(__AVX2__)
    __m256 vsq = _mm256_setzero_ps();
    int i = 0;
    for (; i <= len - 8; i += 8) {
        __m256 v = _mm256_loadu_ps(buf + i);
        vsq = _mm256_fmadd_ps(v, v, vsq);
    }
    float sq = hsum256_ps(vsq);
    for (; i < len; i++) sq += buf[i] * buf[i];
    float inv_rms0 = 1.0f / sqrtf(sq / (float)len + 1e-5f);

    __m256 vir0 = _mm256_set1_ps(inv_rms0);
    __m256 vone = _mm256_set1_ps(1.0f);
    __m256 vneg0 = _mm256_set1_ps(-0.0f);
    __m256 vabsmask = _mm256_castsi256_ps(_mm256_set1_epi32(0x7FFFFFFF));
    __m256 visc = _mm256_set1_ps(inv_softcap);
    __m256 vmean = _mm256_setzero_ps();
    i = 0;
    if (inv_softcap > 0.0f) {
        for (; i <= len - 8; i += 8) {
            __m256 x = _mm256_mul_ps(_mm256_loadu_ps(buf + i), vir0);
            __m256 vt = _mm256_div_ps(x, _mm256_add_ps(vone, fast_exp256_ps(_mm256_xor_ps(x, vneg0))));
            __m256 avt = _mm256_and_ps(vt, vabsmask);
            vt = _mm256_div_ps(vt, _mm256_fmadd_ps(avt, visc, vone));
            _mm256_storeu_ps(buf + i, vt);
            vmean = _mm256_add_ps(vmean, vt);
        }
    } else {
        for (; i <= len - 8; i += 8) {
            __m256 x = _mm256_mul_ps(_mm256_loadu_ps(buf + i), vir0);
            __m256 vt = _mm256_div_ps(x, _mm256_add_ps(vone, fast_exp256_ps(_mm256_xor_ps(x, vneg0))));
            _mm256_storeu_ps(buf + i, vt);
            vmean = _mm256_add_ps(vmean, vt);
        }
    }
    float mean = hsum256_ps(vmean);
    for (; i < len; i++) {
        float vt = fast_silu(buf[i] * inv_rms0);
        if (inv_softcap > 0.0f) vt = vt / (1.0f + fabsf(vt) * inv_softcap);
        buf[i] = vt;
        mean += vt;
    }
    mean /= (float)len;

    __m256 vm = _mm256_set1_ps(mean);
    __m256 vsq2 = _mm256_setzero_ps();
    i = 0;
    for (; i <= len - 8; i += 8) {
        __m256 d = _mm256_sub_ps(_mm256_loadu_ps(buf + i), vm);
        _mm256_storeu_ps(buf + i, d);
        vsq2 = _mm256_fmadd_ps(d, d, vsq2);
    }
    float sq2 = hsum256_ps(vsq2);
    for (; i < len; i++) {
        float d = buf[i] - mean;
        buf[i] = d;
        sq2 += d * d;
    }
    float inv_rms1 = 1.0f / sqrtf(sq2 / (float)len + 1e-5f);
    __m256 vir1 = _mm256_set1_ps(inv_rms1);
    i = 0;
    for (; i <= len - 8; i += 8) {
        _mm256_storeu_ps(buf + i, _mm256_mul_ps(_mm256_loadu_ps(buf + i), vir1));
    }
    for (; i < len; i++) buf[i] *= inv_rms1;
#else
    float sq = 0.0f;
    for (int i = 0; i < len; i++) sq += buf[i] * buf[i];
    float inv_rms0 = 1.0f / sqrtf(sq / (float)len + 1e-5f);
    float mean = 0.0f;
    if (inv_softcap > 0.0f) {
        for (int i = 0; i < len; i++) {
            float vt = fast_silu(buf[i] * inv_rms0);
            vt = vt / (1.0f + fabsf(vt) * inv_softcap);
            buf[i] = vt;
            mean += vt;
        }
    } else {
        for (int i = 0; i < len; i++) {
            float vt = fast_silu(buf[i] * inv_rms0);
            buf[i] = vt;
            mean += vt;
        }
    }
    mean /= (float)len;
    float sq2 = 0.0f;
    for (int i = 0; i < len; i++) {
        float d = buf[i] - mean;
        buf[i] = d;
        sq2 += d * d;
    }
    float inv_rms1 = 1.0f / sqrtf(sq2 / (float)len + 1e-5f);
    for (int i = 0; i < len; i++) buf[i] *= inv_rms1;
#endif
}

static inline void encode_attn_set1(
    const float * __restrict__ obs,
    int cnt_off,
    int data_off,
    int max_items,
    int item_dim,
    const float * __restrict__ w1, const float * __restrict__ b1,
    const float * __restrict__ w2, const float * __restrict__ b2,
    const float * __restrict__ wa, float ba,
    float * __restrict__ out_dst,
    int out_off,
    int signed_out
) {
    int cnt = (int)lrintf(obs[cnt_off]);
    if (cnt < 0) cnt = 0;
    if (cnt > max_items) cnt = max_items;
    if (cnt == 0) {
        memset(out_dst + out_off, 0, sizeof(float) * ATTN_H * 2);
        return;
    }
    float emb[12 * ATTN_H];
    float logits[12];
    float enc1[ATTN_H];
    float max_l = -1e9f;

    for (int n = 0; n < cnt; n++) {
        const float *x = obs + data_off + n * item_dim;
        for (int i = 0; i < ATTN_H; i++) {
            float s = b1[i] + dot_f32(w1 + i * item_dim, x, item_dim);
            enc1[i] = fast_silu(s);
        }
        float *e_dst = emb + n * ATTN_H;
        float a_score = ba;
        for (int i = 0; i < ATTN_H; i++) {
            float s = b2[i] + dot_f32(w2 + i * ATTN_H, enc1, ATTN_H);
            float v = signed_out ? s : fast_silu(s);
            e_dst[i] = v;
            if (n == 0 || v > out_dst[out_off + i]) out_dst[out_off + i] = v;
            a_score += wa[i] * v;
        }
        logits[n] = a_score;
        if (a_score > max_l) max_l = a_score;
    }
    float w_sum = 0.0f;
    for (int n = 0; n < cnt; n++) {
        float ew = expf(logits[n] - max_l);
        logits[n] = ew;
        w_sum += ew;
    }
    float inv_w = w_sum > 1e-12f ? (1.0f / w_sum) : (1.0f / (float)cnt);
    float *attn_dst = out_dst + out_off + ATTN_H;
    memset(attn_dst, 0, sizeof(float) * ATTN_H);
    for (int n = 0; n < cnt; n++) {
        float wt = logits[n] * inv_w;
        const float *e_src = emb + n * ATTN_H;
        for (int i = 0; i < ATTN_H; i++) attn_dst[i] += wt * e_src[i];
    }
}

static inline void encode_attn_set2(
    const float * __restrict__ obs,
    int cnt_off,
    int data_off,
    int max_items,
    int item_dim,
    const float * __restrict__ w1, const float * __restrict__ b1,
    const float * __restrict__ w2, const float * __restrict__ b2,
    const float * __restrict__ wa, const float * __restrict__ ba,
    float * __restrict__ out_dst,
    int out_off,
    int signed_out,
    float * __restrict__ emb_save_dst,
    float * __restrict__ logit1_save_dst
) {
    int cnt = (int)lrintf(obs[cnt_off]);
    if (cnt < 0) cnt = 0;
    if (cnt > max_items) cnt = max_items;
    if (cnt == 0) {
        memset(out_dst + out_off, 0, sizeof(float) * ATTN_H * 3);
        return;
    }
    float emb[12 * ATTN_H];
    float l0[12], l1[12];
    float enc1[ATTN_H];
    float max0 = -1e9f, max1 = -1e9f;

    for (int n = 0; n < cnt; n++) {
        const float *x = obs + data_off + n * item_dim;
        for (int i = 0; i < ATTN_H; i++) {
            float s = b1[i] + dot_f32(w1 + i * item_dim, x, item_dim);
            enc1[i] = fast_silu(s);
        }
        float *e_dst = emb + n * ATTN_H;
        float s0 = ba[0], s1 = ba[1];
        for (int i = 0; i < ATTN_H; i++) {
            float s = b2[i] + dot_f32(w2 + i * ATTN_H, enc1, ATTN_H);
            float v = signed_out ? s : fast_silu(s);
            e_dst[i] = v;
            if (emb_save_dst) emb_save_dst[n * ATTN_H + i] = v;
            if (n == 0 || v > out_dst[out_off + i]) out_dst[out_off + i] = v;
            s0 += wa[i] * v;
            s1 += wa[ATTN_H + i] * v;
        }
        l0[n] = s0;
        l1[n] = s1;
        if (s0 > max0) max0 = s0;
        if (s1 > max1) max1 = s1;
    }
    float ws0 = 0.0f, ws1 = 0.0f;
    for (int n = 0; n < cnt; n++) {
        float e0 = expf(l0[n] - max0);
        float e1 = expf(l1[n] - max1);
        l0[n] = e0;
        l1[n] = e1;
        if (logit1_save_dst) logit1_save_dst[n] = e1;
        ws0 += e0;
        ws1 += e1;
    }
    float inv0 = ws0 > 1e-12f ? (1.0f / ws0) : (1.0f / (float)cnt);
    float inv1 = ws1 > 1e-12f ? (1.0f / ws1) : (1.0f / (float)cnt);
    float *a0_dst = out_dst + out_off + ATTN_H;
    float *a1_dst = out_dst + out_off + ATTN_H * 2;
    memset(a0_dst, 0, sizeof(float) * ATTN_H * 2);
    for (int n = 0; n < cnt; n++) {
        float wt0 = l0[n] * inv0;
        float wt1 = l1[n] * inv1;
        const float *e_src = emb + n * ATTN_H;
        for (int i = 0; i < ATTN_H; i++) {
            a0_dst[i] += wt0 * e_src[i];
            a1_dst[i] += wt1 * e_src[i];
        }
    }
}

/*
 * Create a native model handle.
 * `cfg` is int32[25], `fcfg` is float[6], `ptrs` is an array of 72 pointers (void*[72]).
 */
void *nova_bitnet_create(
    const int32_t *cfg,
    const float *fcfg,
    const void * const *ptrs
) {
    const float *core_enc_w = (const float *)ptrs[0], *core_enc_b = (const float *)ptrs[1];
    const float *s1 = (const float *)ptrs[2], *sb1 = (const float *)ptrs[3], *s2 = (const float *)ptrs[4], *sb2 = (const float *)ptrs[5], *sa = (const float *)ptrs[6], *sab = (const float *)ptrs[7];
    const float *p1 = (const float *)ptrs[8], *pb1 = (const float *)ptrs[9], *p2 = (const float *)ptrs[10], *pb2 = (const float *)ptrs[11], *pa = (const float *)ptrs[12], *pab = (const float *)ptrs[13];
    const float *a1 = (const float *)ptrs[14], *ab1 = (const float *)ptrs[15], *a2 = (const float *)ptrs[16], *ab2 = (const float *)ptrs[17], *aa = (const float *)ptrs[18];
    const float *o1 = (const float *)ptrs[19], *ob1 = (const float *)ptrs[20], *o2 = (const float *)ptrs[21], *ob2 = (const float *)ptrs[22], *oa = (const float *)ptrs[23];
    const float *pl1 = (const float *)ptrs[24], *plb1 = (const float *)ptrs[25], *pl2 = (const float *)ptrs[26], *plb2 = (const float *)ptrs[27], *pla = (const float *)ptrs[28];
    const float *rad_w = (const float *)ptrs[29], *rad_b = (const float *)ptrs[30];
    const float *z_bias = (const float *)ptrs[31];
    const uint32_t *w1_bin = (const uint32_t *)ptrs[32]; const float *w1_alpha = (const float *)ptrs[33], *b1 = (const float *)ptrs[34];
    const uint32_t *wgi_bin = (const uint32_t *)ptrs[35]; const float *wgi_alpha = (const float *)ptrs[36], *bgi = (const float *)ptrs[37];
    const float *wgh = (const float *)ptrs[38], *bgh = (const float *)ptrs[39];
    const uint32_t *w2_bin = (const uint32_t *)ptrs[40]; const float *w2_alpha = (const float *)ptrs[41], *b2 = (const float *)ptrs[42];
    const uint32_t *wg_bin = (const uint32_t *)ptrs[43]; const float *wg_alpha = (const float *)ptrs[44];
    const uint32_t *w2b_bin = (const uint32_t *)ptrs[45]; const float *w2b_alpha = (const float *)ptrs[46], *b2b = (const float *)ptrs[47];
    const uint32_t *w2c_bin = (const uint32_t *)ptrs[48]; const float *w2c_alpha = (const float *)ptrs[49], *b2c = (const float *)ptrs[50];
    const uint32_t *w2d_bin = (const uint32_t *)ptrs[51]; const float *w2d_alpha = (const float *)ptrs[52], *b2d = (const float *)ptrs[53];
    const float *attn_res_q = (const float *)ptrs[54], *attn_res_b = (const float *)ptrs[55];
    const float *wnav_h = (const float *)ptrs[56], *wnav_g = (const float *)ptrs[57], *wnav_core = (const float *)ptrs[58], *bnav = (const float *)ptrs[59];
    const float *wtac_h = (const float *)ptrs[60], *wtac_g = (const float *)ptrs[61], *wtac_core = (const float *)ptrs[62], *btac = (const float *)ptrs[63];
    const float *wtgt_qg = (const float *)ptrs[64], *wtgt_qe = (const float *)ptrs[65], *wtgt_none = (const float *)ptrs[66];
    const float *w_flight = (const float *)ptrs[67], *b_flight = (const float *)ptrs[68], *w_gout = (const float *)ptrs[69], *w_skip = (const float *)ptrs[70], *w_int_flight_bias = (const float *)ptrs[71];
    NativeUnifiedModel *m = (NativeUnifiedModel *)calloc(1, sizeof(NativeUnifiedModel));
    if (!m) return NULL;
    m->obs_dim = cfg[0];
    m->core_dim = cfg[1];
    m->act_dim = cfg[2];
    m->max_planets = cfg[3];
    m->planet_dim = cfg[4];
    m->trunk_in = cfg[5];
    m->res_h = cfg[6];
    m->gru_dim = cfg[7];
    m->rnn_is_none = cfg[8];
    m->signed_enc = cfg[9];
    m->post_center_norm = cfg[10];
    m->has_attn_res = cfg[11];
    m->attn_res_sites = cfg[12];
    m->has_dual_router = cfg[13];
    m->has_target_pointer = cfg[14];
    m->has_fc2c = cfg[15];
    m->has_fc2d = cfg[16];
    m->has_z_bias = cfg[17];
    m->has_int_flight_bias = cfg[18];
    m->ship_cnt_off = cfg[19];
    m->proj_cnt_off = cfg[20];
    m->ast_cnt_off = cfg[21];
    m->ore_cnt_off = cfg[22];
    m->planet_cnt_off = cfg[23];
    m->radar_off = cfg[24];

    m->inv_softcap = fcfg[0];
    m->inv_router_tau = fcfg[1];
    m->aab = fcfg[2];
    m->oab = fcfg[3];
    m->plab = fcfg[4];
    m->btgt_none = fcfg[5];

    int H = m->res_h;
    int G = m->gru_dim;
    int C = m->core_dim;
    int A = m->act_dim;
    int TI = m->trunk_in;
    int w_ti = (TI + 31) >> 5;
    int w_h = (H + 31) >> 5;
    int w_g = (G + 31) >> 5;

    m->core_enc_w = alloc_copy_f32(core_enc_w, (size_t)CORE_EMB_DIM * C);
    m->core_enc_b = alloc_copy_f32(core_enc_b, CORE_EMB_DIM);
    m->s1 = alloc_copy_f32(s1, ATTN_H * SHIP_DIM); m->sb1 = alloc_copy_f32(sb1, ATTN_H);
    m->s2 = alloc_copy_f32(s2, ATTN_H * ATTN_H);   m->sb2 = alloc_copy_f32(sb2, ATTN_H);
    m->sa = alloc_copy_f32(sa, ATTN_H * 2);        m->sab = alloc_copy_f32(sab, 2);
    m->p1 = alloc_copy_f32(p1, ATTN_H * PROJ_DIM); m->pb1 = alloc_copy_f32(pb1, ATTN_H);
    m->p2 = alloc_copy_f32(p2, ATTN_H * ATTN_H);   m->pb2 = alloc_copy_f32(pb2, ATTN_H);
    m->pa = alloc_copy_f32(pa, ATTN_H * 2);        m->pab = alloc_copy_f32(pab, 2);
    m->a1 = alloc_copy_f32(a1, ATTN_H * AST_DIM);  m->ab1 = alloc_copy_f32(ab1, ATTN_H);
    m->a2 = alloc_copy_f32(a2, ATTN_H * ATTN_H);   m->ab2 = alloc_copy_f32(ab2, ATTN_H);
    m->aa = alloc_copy_f32(aa, ATTN_H);
    m->o1 = alloc_copy_f32(o1, ATTN_H * ORE_DIM);  m->ob1 = alloc_copy_f32(ob1, ATTN_H);
    m->o2 = alloc_copy_f32(o2, ATTN_H * ATTN_H);   m->ob2 = alloc_copy_f32(ob2, ATTN_H);
    m->oa = alloc_copy_f32(oa, ATTN_H);
    m->pl1 = alloc_copy_f32(pl1, (size_t)ATTN_H * m->planet_dim); m->plb1 = alloc_copy_f32(plb1, ATTN_H);
    m->pl2 = alloc_copy_f32(pl2, ATTN_H * ATTN_H);                m->plb2 = alloc_copy_f32(plb2, ATTN_H);
    m->pla = alloc_copy_f32(pla, ATTN_H);
    m->rad_w = alloc_copy_f32(rad_w, RADAR_OUT_CH * RADAR_CH * 3);
    m->rad_b = alloc_copy_f32(rad_b, RADAR_OUT_CH);
    if (m->has_z_bias) m->z_bias = alloc_copy_f32(z_bias, TI);

    m->w1_bin = alloc_copy_u32(w1_bin, (size_t)H * w_ti);
    m->w1_alpha = alloc_copy_f32(w1_alpha, H);
    m->b1 = alloc_copy_f32(b1, H);
    m->wgi_bin = alloc_copy_u32(wgi_bin, (size_t)(3 * G) * w_h);
    m->wgi_alpha = alloc_copy_f32(wgi_alpha, 3 * G);
    m->bgi = alloc_copy_f32(bgi, 3 * G);
    m->wgh = alloc_copy_f32(wgh, (size_t)(3 * G) * G);
    m->bgh = alloc_copy_f32(bgh, 3 * G);
    m->w2_bin = alloc_copy_u32(w2_bin, (size_t)H * w_h);
    m->w2_alpha = alloc_copy_f32(w2_alpha, H);
    m->b2 = alloc_copy_f32(b2, H);
    m->wg_bin = alloc_copy_u32(wg_bin, (size_t)H * w_g);
    m->wg_alpha = alloc_copy_f32(wg_alpha, H);
    m->w2b_bin = alloc_copy_u32(w2b_bin, (size_t)H * w_h);
    m->w2b_alpha = alloc_copy_f32(w2b_alpha, H);
    m->b2b = alloc_copy_f32(b2b, H);
    if (m->has_fc2c) {
        m->w2c_bin = alloc_copy_u32(w2c_bin, (size_t)H * w_h);
        m->w2c_alpha = alloc_copy_f32(w2c_alpha, H);
        m->b2c = alloc_copy_f32(b2c, H);
    }
    if (m->has_fc2d) {
        m->w2d_bin = alloc_copy_u32(w2d_bin, (size_t)H * w_h);
        m->w2d_alpha = alloc_copy_f32(w2d_alpha, H);
        m->b2d = alloc_copy_f32(b2d, H);
    }

    // Precompute exact b2 + fc_g(zeros) when rnn_is_none == 1 (sign(0.0f) == +1 -> all-1s bitmask!)
    if (m->rnn_is_none) {
        float zeros[MAX_GRU_H];
        uint32_t zpack[4];
        memset(zeros, 0, sizeof(zeros));
        pack_sign_bits(zeros, G, zpack);
        m->fcg_zero_bias = alloc_copy_f32(b2, H);
        run_bin_layer(m->wg_bin, m->wg_alpha, NULL, zpack, H, G, m->fcg_zero_bias, 1);
    }

    if (m->has_attn_res) {
        int b_tot = 0;
        for (int s = 0; s < m->attn_res_sites; s++) b_tot += s + 2;
        m->attn_res_q = alloc_copy_f32(attn_res_q, (size_t)m->attn_res_sites * H);
        m->attn_res_b = alloc_copy_f32(attn_res_b, b_tot);
    }
    if (m->has_dual_router) {
        m->wnav_h = alloc_copy_f32(wnav_h, (size_t)INTENT_DIM * H);
        m->wnav_g = alloc_copy_f32(wnav_g, (size_t)INTENT_DIM * G);
        m->wnav_core = alloc_copy_f32(wnav_core, (size_t)INTENT_DIM * C);
        m->bnav = alloc_copy_f32(bnav, INTENT_DIM);
        m->wtac_h = alloc_copy_f32(wtac_h, (size_t)INTENT_DIM * H);
        m->wtac_g = alloc_copy_f32(wtac_g, (size_t)INTENT_DIM * G);
        m->wtac_core = alloc_copy_f32(wtac_core, (size_t)INTENT_DIM * C);
        m->btac = alloc_copy_f32(btac, INTENT_DIM);
    }
    if (m->has_target_pointer) {
        m->wtgt_qg = alloc_copy_f32(wtgt_qg, (size_t)ATTN_H * G);
        m->wtgt_qe = alloc_copy_f32(wtgt_qe, (size_t)ATTN_H * CORE_EMB_DIM);
        m->wtgt_none = alloc_copy_f32(wtgt_none, G);
    }
    m->w_flight = alloc_copy_f32(w_flight, (size_t)A * H);
    m->b_flight = alloc_copy_f32(b_flight, A);
    m->w_gout = alloc_copy_f32(w_gout, (size_t)A * G);
    m->w_skip = alloc_copy_f32(w_skip, (size_t)INTENT_DIM * A * C);
    if (m->has_int_flight_bias) {
        m->w_int_flight_bias = alloc_copy_f32(w_int_flight_bias, (size_t)INTENT_DIM * A);
    }
    return m;
}

static inline void eval_router(
    const float * __restrict__ w_h,
    const float * __restrict__ b_r,
    const float * __restrict__ w_g,
    const float * __restrict__ w_c,
    const float * __restrict__ h_final,
    const float * __restrict__ h_gru,
    const float * __restrict__ obs,
    int H, int G, int C, int rnn_is_none, float inv_tau,
    float * __restrict__ dst_probs,
    int *best_out
) {
    float max_l = -1e9f;
    int best_m = 0;
    for (int m = 0; m < INTENT_DIM; m++) {
        float s = b_r[m] + dot_f32(w_h + m * H, h_final, H) + dot_f32(w_c + m * C, obs, C);
        if (!rnn_is_none) s += dot_f32(w_g + m * G, h_gru, G);
        float sc = s * inv_tau;
        dst_probs[m] = sc;
        if (sc > max_l) { max_l = sc; best_m = m; }
    }
    float w_sum = 0.0f;
    for (int m = 0; m < INTENT_DIM; m++) {
        float d = dst_probs[m] - max_l;
        if (d < -30.0f) d = -30.0f;
        float e = expf(d);
        dst_probs[m] = e;
        w_sum += e;
    }
    float inv_s = w_sum > 1e-12f ? (1.0f / w_sum) : (1.0f / (float)INTENT_DIM);
    for (int m = 0; m < INTENT_DIM; m++) dst_probs[m] *= inv_s;
    *best_out = best_m;
}

static inline void attnres_combine(
    const NativeUnifiedModel *m,
    const float *v_stack,
    int n_src,
    int site_idx,
    float *h_cur
) {
    int H = m->res_h;
    if (m->has_attn_res) {
        const float *q = m->attn_res_q + site_idx * H;
        int b_off = 0;
        for (int s = 0; s < site_idx; s++) b_off += s + 2;
        const float *b = m->attn_res_b + b_off;
        float scores[8];
        float mx = -1e9f;
        for (int i = 0; i < n_src; i++) {
            float sc = b[i] + dot_f32(v_stack + i * H, q, H);
            scores[i] = sc;
            if (sc > mx) mx = sc;
        }
        float sm = 0.0f;
        for (int i = 0; i < n_src; i++) {
            float e = expf(scores[i] - mx);
            scores[i] = e;
            sm += e;
        }
        float inv = sm > 1e-12f ? (1.0f / sm) : (1.0f / (float)n_src);
        float a0 = scores[0] * inv;
        const float *v0 = v_stack;
#if defined(__AVX2__)
        __m256 va0 = _mm256_set1_ps(a0);
        int c = 0;
        for (; c <= H - 8; c += 8) _mm256_storeu_ps(h_cur + c, _mm256_mul_ps(va0, _mm256_loadu_ps(v0 + c)));
        for (; c < H; c++) h_cur[c] = a0 * v0[c];
        for (int i = 1; i < n_src; i++) {
            __m256 vai = _mm256_set1_ps(scores[i] * inv);
            const float *vi = v_stack + i * H;
            c = 0;
            for (; c <= H - 8; c += 8) _mm256_storeu_ps(h_cur + c, _mm256_fmadd_ps(vai, _mm256_loadu_ps(vi + c), _mm256_loadu_ps(h_cur + c)));
            for (; c < H; c++) h_cur[c] += scores[i] * inv * vi[c];
        }
#else
        for (int c = 0; c < H; c++) h_cur[c] = a0 * v0[c];
        for (int i = 1; i < n_src; i++) {
            float ai = scores[i] * inv;
            const float *vi = v_stack + i * H;
            for (int c = 0; c < H; c++) h_cur[c] += ai * vi[c];
        }
#endif
    } else if (n_src == 2) {
        const float *v0 = v_stack;
        const float *v1 = v_stack + H;
        for (int c = 0; c < H; c++) h_cur[c] = v0[c] + v1[c];
    } else {
        const float *vn = v_stack + (n_src - 1) * H;
        for (int c = 0; c < H; c++) h_cur[c] += vn[c];
    }
}

/*
 * Evaluate full v14/v22 Dual-Router Unified Pure-BitNet forward pass in native C!
 * Writes:
 *   - out_actions[act_dim]
 *   - out_raw_logits[act_dim]
 *   - out_nav_probs[5]
 *   - out_tac_probs[5]
 *   - out_tgt_logits[5] (when has_target_pointer)
 *   - out_meta[3] = { dom_nav, best_ship_idx_or_neg1, valid_target_ships }
 * Updates gru_hidden[gru_dim] in place.
 */
int32_t nova_bitnet_eval_flight(
    const void *handle,
    const float * __restrict__ obs,
    float * __restrict__ gru_hidden,
    float * __restrict__ out_actions,
    float * __restrict__ out_raw_logits,
    float * __restrict__ out_nav_probs,
    float * __restrict__ out_tac_probs,
    float * __restrict__ out_tgt_logits,
    int32_t * __restrict__ out_meta
) {
    const NativeUnifiedModel *m = (const NativeUnifiedModel *)handle;
    int H = m->res_h;
    int G = m->gru_dim;
    int C = m->core_dim;
    int A = m->act_dim;
    int TI = m->trunk_in;
    int s_enc = m->signed_enc;

    float trunk_in[MAX_TRUNK_IN];
    float core_emb[CORE_EMB_DIM];
    float ship_emb[MAX_SHIPS * ATTN_H];
    float ship_l1[MAX_SHIPS];

    // 0) CoreEncoder (C -> 64) + centeredRmsNormSiLU
    for (int i = 0; i < CORE_EMB_DIM; i++) {
        trunk_in[i] = m->core_enc_b[i] + dot_f32(m->core_enc_w + i * C, obs, C);
    }
    centered_rms_norm_silu_inplace(trunk_in, CORE_EMB_DIM);
    if (m->has_target_pointer) memcpy(core_emb, trunk_in, sizeof(float) * CORE_EMB_DIM);

    int off = CORE_EMB_DIM;
    encode_attn_set2(
        obs, m->ship_cnt_off, m->ship_cnt_off + 1, MAX_SHIPS, SHIP_DIM,
        m->s1, m->sb1, m->s2, m->sb2, m->sa, m->sab,
        trunk_in, off, s_enc,
        m->has_target_pointer ? ship_emb : NULL,
        m->has_target_pointer ? NULL : ship_l1
    );
    int ship_cnt = (int)lrintf(obs[m->ship_cnt_off]);
    if (ship_cnt < 0) ship_cnt = 0;
    if (ship_cnt > MAX_SHIPS) ship_cnt = MAX_SHIPS;
    off += ATTN_H * 3;

    encode_attn_set2(
        obs, m->proj_cnt_off, m->proj_cnt_off + 1, MAX_PROJS, PROJ_DIM,
        m->p1, m->pb1, m->p2, m->pb2, m->pa, m->pab,
        trunk_in, off, s_enc, NULL, NULL
    );
    off += ATTN_H * 3;

    encode_attn_set1(
        obs, m->ast_cnt_off, m->ast_cnt_off + 1, MAX_ASTS, AST_DIM,
        m->a1, m->ab1, m->a2, m->ab2, m->aa, m->aab,
        trunk_in, off, s_enc
    );
    off += ATTN_H * 2;

    encode_attn_set1(
        obs, m->ore_cnt_off, m->ore_cnt_off + 1, MAX_ORES, ORE_DIM,
        m->o1, m->ob1, m->o2, m->ob2, m->oa, m->oab,
        trunk_in, off, s_enc
    );
    off += ATTN_H * 2;

    encode_attn_set1(
        obs, m->planet_cnt_off, m->planet_cnt_off + 1, m->max_planets, m->planet_dim,
        m->pl1, m->plb1, m->pl2, m->plb2, m->pla, m->plab,
        trunk_in, off, s_enc
    );
    off += ATTN_H * 2;

    // Circular 1D Radar Conv (16 sectors x 3 ch -> 8 ch, k=3 wrap) + 4-quadrant max pool
    float rad_conv[RADAR_SECTORS * RADAR_OUT_CH];
    const float *rw = m->rad_w;
    const float *rb = m->rad_b;
    int r_off = m->radar_off;
    for (int s = 0; s < RADAR_SECTORS; s++) {
        int sp = (s + 15) & 15;
        int sn = (s + 1) & 15;
        const float *op = obs + r_off + sp * RADAR_CH;
        const float *oc_in = obs + r_off + s * RADAR_CH;
        const float *on = obs + r_off + sn * RADAR_CH;
        float *dst = rad_conv + s * RADAR_OUT_CH;
        for (int oc = 0; oc < RADAR_OUT_CH; oc++) {
            const float *wb = rw + oc * 9;
            float sum = rb[oc]
                + wb[0] * op[0] + wb[1] * oc_in[0] + wb[2] * on[0]
                + wb[3] * op[1] + wb[4] * oc_in[1] + wb[5] * on[1]
                + wb[6] * op[2] + wb[7] * oc_in[2] + wb[8] * on[2];
            dst[oc] = s_enc ? sum : fast_silu(sum);
        }
    }
    for (int q = 0; q < 4; q++) {
        float *qd = trunk_in + off + q * RADAR_OUT_CH;
        int s0 = (q * 4 + 15) & 15;
        int s1 = (q * 4) & 15;
        int s2 = (q * 4 + 1) & 15;
        int s3 = (q * 4 + 2) & 15;
        const float *r0 = rad_conv + s0 * RADAR_OUT_CH;
        const float *r1 = rad_conv + s1 * RADAR_OUT_CH;
        const float *r2 = rad_conv + s2 * RADAR_OUT_CH;
        const float *r3 = rad_conv + s3 * RADAR_OUT_CH;
        for (int oc = 0; oc < RADAR_OUT_CH; oc++) {
            float m01 = r0[oc] > r1[oc] ? r0[oc] : r1[oc];
            float m23 = r2[oc] > r3[oc] ? r2[oc] : r3[oc];
            qd[oc] = m01 > m23 ? m01 : m23;
        }
    }

    if (m->has_z_bias) {
        for (int i = 0; i < TI; i++) trunk_in[i] += m->z_bias[i];
    }

    // 1) Pure-BitNet W1A1 Trunk
    float v_stack[5 * MAX_RES_H];
    float h_cur[MAX_RES_H];
    uint32_t x_pack[MAX_RES_H >> 5];
    uint32_t g_pack[4];

    // fc1 -> v[0]
    pack_sign_bits(trunk_in, TI, x_pack);
    run_bin_layer(m->w1_bin, m->w1_alpha, m->b1, x_pack, H, TI, v_stack, 0);
    if (m->post_center_norm) post_centered_rms_norm_silu_inplace(v_stack, H, m->inv_softcap);
    else centered_rms_norm_silu_inplace(v_stack, H);

    // 2) Recurrence: GRU or No-RNN
    pack_sign_bits(v_stack, H, x_pack);
    if (m->rnn_is_none) {
        memset(gru_hidden, 0, sizeof(float) * G);
        // Block 1: fc2(v[0]) + precomputed (b2 + fc_g(zeros))
        run_bin_layer(m->w2_bin, m->w2_alpha, m->fcg_zero_bias, x_pack, H, H, v_stack + H, 0);
    } else {
        float gi[3 * MAX_GRU_H], gh[3 * MAX_GRU_H];
        run_bin_layer(m->wgi_bin, m->wgi_alpha, m->bgi, x_pack, 3 * G, H, gi, 0);
        for (int i = 0; i < 3 * G; i++) gh[i] = m->bgh[i] + dot_f32(m->wgh + i * G, gru_hidden, G);
        for (int k = 0; k < G; k++) {
            float r = fast_sigmoid(gi[k] + gh[k]);
            float z = fast_sigmoid(gi[G + k] + gh[G + k]);
            float n = tanhf(gi[2 * G + k] + r * gh[2 * G + k]);
            gru_hidden[k] = (1.0f - z) * n + z * gru_hidden[k];
        }
        run_bin_layer(m->w2_bin, m->w2_alpha, m->b2, x_pack, H, H, v_stack + H, 0);
        pack_sign_bits(gru_hidden, G, g_pack);
        run_bin_layer(m->wg_bin, m->wg_alpha, NULL, g_pack, H, G, v_stack + H, 1);
    }
    if (m->post_center_norm) post_centered_rms_norm_silu_inplace(v_stack + H, H, m->inv_softcap);
    else centered_rms_norm_silu_inplace(v_stack + H, H);

    // Block 2: fc2b -> v[2]
    attnres_combine(m, v_stack, 2, 0, h_cur);
    pack_sign_bits(h_cur, H, x_pack);
    run_bin_layer(m->w2b_bin, m->w2b_alpha, m->b2b, x_pack, H, H, v_stack + 2 * H, 0);
    if (m->post_center_norm) post_centered_rms_norm_silu_inplace(v_stack + 2 * H, H, m->inv_softcap);
    else centered_rms_norm_silu_inplace(v_stack + 2 * H, H);
    int n_src = 3;

    if (m->has_fc2c) {
        attnres_combine(m, v_stack, n_src, n_src - 2, h_cur);
        pack_sign_bits(h_cur, H, x_pack);
        run_bin_layer(m->w2c_bin, m->w2c_alpha, m->b2c, x_pack, H, H, v_stack + n_src * H, 0);
        if (m->post_center_norm) post_centered_rms_norm_silu_inplace(v_stack + n_src * H, H, m->inv_softcap);
        else centered_rms_norm_silu_inplace(v_stack + n_src * H, H);
        n_src++;
    }
    if (m->has_fc2d) {
        attnres_combine(m, v_stack, n_src, n_src - 2, h_cur);
        pack_sign_bits(h_cur, H, x_pack);
        run_bin_layer(m->w2d_bin, m->w2d_alpha, m->b2d, x_pack, H, H, v_stack + n_src * H, 0);
        if (m->post_center_norm) post_centered_rms_norm_silu_inplace(v_stack + n_src * H, H, m->inv_softcap);
        else centered_rms_norm_silu_inplace(v_stack + n_src * H, H);
        n_src++;
    }
    attnres_combine(m, v_stack, n_src, n_src - 2, h_cur);

    // 4d) Target selection (TargetPointer or attention-head-1 fallback)
    int best_ship_idx = -1;
    int valid_ships = 0;
    int ship_data_off = m->ship_cnt_off + 1;
    if (m->has_target_pointer) {
        float tgt_q[ATTN_H];
        for (int d = 0; d < ATTN_H; d++) {
            float q = m->sa[ATTN_H + d] + dot_f32(m->wtgt_qe + d * CORE_EMB_DIM, core_emb, CORE_EMB_DIM);
            if (!m->rnn_is_none) q += dot_f32(m->wtgt_qg + d * G, gru_hidden, G);
            tgt_q[d] = q;
        }
        float b_sa1 = m->sab[1];
        for (int k = 0; k < MAX_SHIPS; k++) {
            if (k < ship_cnt && obs[ship_data_off + k * SHIP_DIM + 10] <= 0.5f) {
                valid_ships++;
                out_tgt_logits[k] = b_sa1 + dot_f32(tgt_q, ship_emb + k * ATTN_H, ATTN_H);
            } else {
                out_tgt_logits[k] = -1e9f;
            }
        }
        out_tgt_logits[MAX_SHIPS] = m->btgt_none + (m->rnn_is_none ? 0.0f : dot_f32(m->wtgt_none, gru_hidden, G));
    } else {
        float best_wt = -1.0f;
        for (int k = 0; k < ship_cnt; k++) {
            int is_inv = obs[ship_data_off + k * SHIP_DIM + 10] > 0.5f;
            float wt = ship_l1[k] * (is_inv ? 1e-4f : 1.0f);
            if (wt > best_wt) { best_wt = wt; best_ship_idx = k; }
        }
    }

    // 5 & 6) Dual-Router Soft-MoE Flight Head
    int dom_nav = 0;
    eval_router(m->wnav_h, m->bnav, m->wnav_g, m->wnav_core, h_cur, gru_hidden, obs, H, G, C, m->rnn_is_none, m->inv_router_tau, out_nav_probs, &dom_nav);
    int dom_tac = 0;
    eval_router(m->wtac_h, m->btac, m->wtac_g, m->wtac_core, h_cur, gru_hidden, obs, H, G, C, m->rnn_is_none, m->inv_router_tau, out_tac_probs, &dom_tac);

    for (int i = 0; i < A; i++) {
        float s = m->b_flight[i] + dot_f32(m->w_flight + i * H, h_cur, H);
        if (!m->rnn_is_none) s += dot_f32(m->w_gout + i * G, gru_hidden, G);
        const float *probs = (i == 3 || i == 4 || i == 6) ? out_tac_probs : out_nav_probs;
        for (int k = 0; k < INTENT_DIM; k++) {
            float pk = probs[k];
            if (pk < 1e-6f) continue;
            float ks = m->has_int_flight_bias ? m->w_int_flight_bias[k * A + i] : 0.0f;
            ks += dot_f32(m->w_skip + (k * A + i) * C, obs, C);
            s += pk * ks;
        }
        out_raw_logits[i] = s;
        out_actions[i] = (i == 0) ? tanhf(s) : fast_sigmoid(s);
    }

    out_meta[0] = dom_nav;
    out_meta[1] = best_ship_idx;
    out_meta[2] = valid_ships;
    return dom_nav;
}

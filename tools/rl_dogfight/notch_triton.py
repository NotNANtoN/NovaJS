"""
Custom Fused Triton CUDA Kernels for Pure-BitNet Notch (`PureBitLinear`).

Accelerates ALL four hot paths on NVIDIA GPUs (RTX 4090 / Ada / Ampere / Hopper)
while keeping 100% ZERO float 2D master weights & ZERO float 2D optimizer states:
  1. `notch_linear_fwd_triton`:
     Reads `w_int` directly as `int8` (4x lower weight HBM traffic than FP32),
     fuses `binary_act` (+1/-1) in registers (zero `x_eff` allocation), uses
     FP16 Tensor Cores (bit-exact for W1A1!) or TF32/FP32 for W1.58, and fuses
     `* scale + bias` in the epilogue.
  2. `notch_linear_bwd_x_triton`:
     Computes `dx = (dy * scale) @ w_int` in a single fused Tensor-Core kernel
     reading `w_int` directly as `int8` (zero `dy_scaled` or `w_f` allocation).
  3. `notch_linear_bwd_w_dscale_triton`:
     Computes `g_unscaled = dy^T @ x_eff` (fusing `binary_act` in registers) and
     fuses `dscale = (g_unscaled * w_int).sum(dim=1)` + optional in-place
     gradient accumulation into `grad_accum` / split-half buffers.
  4. `notch_morris_commit_triton` & `notch_ema_update_triton`:
     Single-kernel row-parallel SRAM-fused Notch Morris conviction-counter
     optimizer (Riemannian tangent projection + row variance EMA + int8
     stochastic-rounding momentum via GPU Philox PRNG + No-PE3 per-row unit-RMS
     & `3*tanh(s/3)` saturation + exact ternary effective-count deadband +
     exponential Morris step + weight flip) and Integer-FSM Polyak EMA!
"""

from __future__ import annotations

from typing import Optional, Tuple

import torch

try:
    import triton
    import triton.language as tl
    from triton.language.extra import libdevice as tl_libdevice

    HAS_TRITON = True
except Exception:  # pragma: no cover - CPU/MPS machines without Triton
    triton = None  # type: ignore[assignment]
    tl = None  # type: ignore[assignment]
    tl_libdevice = None  # type: ignore[assignment]
    HAS_TRITON = False


def triton_available(device: torch.device) -> bool:
    return HAS_TRITON and device.type == "cuda"


if HAS_TRITON:

    @triton.jit
    def _notch_linear_fwd_kernel(
        x_ptr,
        w_ptr,
        scale_ptr,
        bias_ptr,
        y_ptr,
        M,
        N,
        K,
        stride_xm,
        stride_xk,
        stride_wn,
        stride_wk,
        stride_ym,
        stride_yn,
        HAS_BIAS: tl.constexpr,
        BINARY_ACT: tl.constexpr,
        BLOCK_M: tl.constexpr,
        BLOCK_N: tl.constexpr,
        BLOCK_K: tl.constexpr,
    ):
        pid_m = tl.program_id(0)
        pid_n = tl.program_id(1)
        offs_m = pid_m * BLOCK_M + tl.arange(0, BLOCK_M)
        offs_n = pid_n * BLOCK_N + tl.arange(0, BLOCK_N)
        offs_k = tl.arange(0, BLOCK_K)
        mask_m = offs_m < M
        mask_n = offs_n < N

        acc = tl.zeros((BLOCK_M, BLOCK_N), dtype=tl.float32)
        for k0 in range(0, K, BLOCK_K):
            k_idx = k0 + offs_k
            mask_k = k_idx < K
            x_tile = tl.load(
                x_ptr + offs_m[:, None] * stride_xm + k_idx[None, :] * stride_xk,
                mask=mask_m[:, None] & mask_k[None, :],
                other=0.0,
            )
            w_tile = tl.load(
                w_ptr + offs_n[None, :] * stride_wn + k_idx[:, None] * stride_wk,
                mask=mask_k[:, None] & mask_n[None, :],
                other=0,
            )
            if BINARY_ACT:
                # Exact W1A1: {-1,+1} x {-1,+1} fits bit-exactly in FP16 Tensor Cores!
                x_bin = tl.where(x_tile >= 0.0, 1.0, -1.0)
                x_bin = tl.where(mask_m[:, None] & mask_k[None, :], x_bin, 0.0).to(tl.float16)
                w_h = w_tile.to(tl.float16)
                acc = tl.dot(x_bin, w_h, acc=acc, out_dtype=tl.float32)
            else:
                a_f = x_tile.to(tl.float32)
                b_f = w_tile.to(tl.float32)
                acc = tl.dot(a_f, b_f, acc=acc, input_precision="tf32", out_dtype=tl.float32)

        sc = tl.load(scale_ptr + offs_n, mask=mask_n, other=0.0).to(tl.float32)
        out = acc * sc[None, :]
        if HAS_BIAS:
            bi = tl.load(bias_ptr + offs_n, mask=mask_n, other=0.0).to(tl.float32)
            out = out + bi[None, :]

        tl.store(
            y_ptr + offs_m[:, None] * stride_ym + offs_n[None, :] * stride_yn,
            out,
            mask=mask_m[:, None] & mask_n[None, :],
        )

    @triton.jit
    def _notch_linear_bwd_x_kernel(
        dy_ptr,
        w_ptr,
        scale_ptr,
        dx_ptr,
        M,
        N,
        K,
        stride_dym,
        stride_dyn,
        stride_wn,
        stride_wk,
        stride_dxm,
        stride_dxk,
        BLOCK_M: tl.constexpr,
        BLOCK_K: tl.constexpr,
        BLOCK_N: tl.constexpr,
    ):
        pid_m = tl.program_id(0)
        pid_k = tl.program_id(1)
        offs_m = pid_m * BLOCK_M + tl.arange(0, BLOCK_M)
        offs_k = pid_k * BLOCK_K + tl.arange(0, BLOCK_K)
        offs_n = tl.arange(0, BLOCK_N)
        mask_m = offs_m < M
        mask_k = offs_k < K

        acc = tl.zeros((BLOCK_M, BLOCK_K), dtype=tl.float32)
        for n0 in range(0, N, BLOCK_N):
            n_idx = n0 + offs_n
            mask_n = n_idx < N
            dy_tile = tl.load(
                dy_ptr + offs_m[:, None] * stride_dym + n_idx[None, :] * stride_dyn,
                mask=mask_m[:, None] & mask_n[None, :],
                other=0.0,
            ).to(tl.float32)
            sc = tl.load(scale_ptr + n_idx, mask=mask_n, other=0.0).to(tl.float32)
            dy_sc = (dy_tile * sc[None, :]).to(tl.bfloat16)
            w_tile = tl.load(
                w_ptr + n_idx[:, None] * stride_wn + offs_k[None, :] * stride_wk,
                mask=mask_n[:, None] & mask_k[None, :],
                other=0,
            ).to(tl.bfloat16)
            acc = tl.dot(dy_sc, w_tile, acc=acc, out_dtype=tl.float32)

        tl.store(
            dx_ptr + offs_m[:, None] * stride_dxm + offs_k[None, :] * stride_dxk,
            acc,
            mask=mask_m[:, None] & mask_k[None, :],
        )

    @triton.jit
    def _notch_linear_bwd_w_dscale_splitm_kernel(
        dy_ptr,
        x_ptr,
        w_ptr,
        g_out_ptr,
        dscale_ptr,
        M,
        N,
        K,
        stride_dym,
        stride_dyn,
        stride_xm,
        stride_xk,
        stride_wn,
        stride_wk,
        stride_gn,
        stride_gk,
        accum_scale,
        BINARY_ACT: tl.constexpr,
        SPLIT_M: tl.constexpr,
        ACCUM_DIRECT: tl.constexpr,
        BLOCK_N: tl.constexpr,
        BLOCK_K: tl.constexpr,
        BLOCK_M: tl.constexpr,
    ):
        """Split-M parallel g_unscaled = dy^T @ x_eff + fused dscale = (g * w_int).sum(1) saturating all 128 RTX 4090 SMs."""
        pid_n = tl.program_id(0)
        pid_k = tl.program_id(1)
        pid_s = tl.program_id(2)
        offs_n = pid_n * BLOCK_N + tl.arange(0, BLOCK_N)
        offs_k = pid_k * BLOCK_K + tl.arange(0, BLOCK_K)
        offs_m = tl.arange(0, BLOCK_M)
        mask_n = offs_n < N
        mask_k = offs_k < K

        m_per_split = tl.cdiv(M, SPLIT_M)
        m_start = pid_s * m_per_split
        m_end = tl.minimum(M, m_start + m_per_split)

        acc = tl.zeros((BLOCK_N, BLOCK_K), dtype=tl.float32)
        for m0 in range(m_start, m_end, BLOCK_M):
            m_idx = m0 + offs_m
            mask_m = m_idx < m_end
            dy_t = tl.load(
                dy_ptr + m_idx[None, :] * stride_dym + offs_n[:, None] * stride_dyn,
                mask=mask_n[:, None] & mask_m[None, :],
                other=0.0,
            ).to(tl.bfloat16)
            x_tile = tl.load(
                x_ptr + m_idx[:, None] * stride_xm + offs_k[None, :] * stride_xk,
                mask=mask_m[:, None] & mask_k[None, :],
                other=0.0,
            ).to(tl.float32)
            if BINARY_ACT:
                x_tile = tl.where(x_tile >= 0.0, 1.0, -1.0)
                x_tile = tl.where(mask_m[:, None] & mask_k[None, :], x_tile, 0.0)
            acc = tl.dot(dy_t, x_tile.to(tl.bfloat16), acc=acc, out_dtype=tl.float32)

        if ACCUM_DIRECT:
            if accum_scale > 0.0:
                tl.atomic_add(
                    g_out_ptr + offs_n[:, None] * stride_gn + offs_k[None, :] * stride_gk,
                    acc * accum_scale,
                    mask=mask_n[:, None] & mask_k[None, :],
                )
        else:
            if SPLIT_M == 1:
                tl.store(
                    g_out_ptr + offs_n[:, None] * stride_gn + offs_k[None, :] * stride_gk,
                    acc,
                    mask=mask_n[:, None] & mask_k[None, :],
                )
            else:
                tl.atomic_add(
                    g_out_ptr + offs_n[:, None] * stride_gn + offs_k[None, :] * stride_gk,
                    acc,
                    mask=mask_n[:, None] & mask_k[None, :],
                )

        # Fused dscale reduction directly against int8 w_int (zero FP32 w_f allocation!)
        w_tile = tl.load(
            w_ptr + offs_n[:, None] * stride_wn + offs_k[None, :] * stride_wk,
            mask=mask_n[:, None] & mask_k[None, :],
            other=0,
        ).to(tl.float32)
        partial_ds = tl.sum(tl.where(mask_n[:, None] & mask_k[None, :], acc * w_tile, 0.0), axis=1)
        tl.atomic_add(dscale_ptr + offs_n, partial_ds, mask=mask_n)

    @triton.jit
    def _notch_morris_commit_kernel(
        g_ptr,
        w_ptr,
        fsm_ptr,
        mom_q_ptr,
        mom_sc_ptr,
        v_row_ptr,
        scale_ptr,
        flips_ptr,
        K,
        stride_g,
        stride_w,
        stride_f,
        stride_m,
        inv_grad_n,
        step_rate,
        ema_beta,
        mom_beta,
        inv_v_bc,
        inv_mom_bc,
        noise_th,
        fsm_decay,
        morris_alpha,
        deadband_ratio,
        s_max,
        z_lo,
        z_hi,
        multi_step_max,
        rng_seed,
        IS_TERNARY: tl.constexpr,
        HAS_DECAY: tl.constexpr,
        ZERO_GRAD_AFTER: tl.constexpr,
        BLOCK_K: tl.constexpr,
    ):
        """Single-kernel SRAM-fused No-PE3 Notch Morris optimizer (1 CTA per output row)."""
        row = tl.program_id(0)
        offs_k = tl.arange(0, BLOCK_K)
        mask = offs_k < K
        inv_k = 1.0 / tl.cast(K, tl.float32)

        # 1) Load average unscaled grad, 1D scale (clamped to [1e-4, 24.0]), and int8 w_old
        sc_raw = tl.load(scale_ptr + row).to(tl.float32)
        sc_w = tl.minimum(tl.maximum(sc_raw, 1e-4), 24.0)
        tl.store(scale_ptr + row, sc_w)

        g_u = tl.load(g_ptr + row * stride_g + offs_k, mask=mask, other=0.0).to(tl.float32) * inv_grad_n
        if ZERO_GRAD_AFTER:
            tl.store(g_ptr + row * stride_g + offs_k, tl.zeros((BLOCK_K,), dtype=tl.float32), mask=mask)
        w_old_i8 = tl.load(w_ptr + row * stride_w + offs_k, mask=mask, other=0)
        w_f = w_old_i8.to(tl.float32)

        # Scale + Riemannian projection tangent to discrete sphere
        g = tl.where(mask, g_u * sc_w, 0.0)
        gw = tl.sum(g * w_f, axis=0)
        ww = tl.maximum(1.0, tl.sum(tl.where(mask, w_f * w_f, 0.0), axis=0))
        g = tl.where(mask, g - (gw / ww) * w_f, 0.0)

        # 2) Per-row variance EMA (v23.1 eps=1e-16 floor)
        g_ms = tl.sum(g * g, axis=0) * inv_k
        v_prev = tl.load(v_row_ptr + row).to(tl.float32)
        v_new = ema_beta * v_prev + (1.0 - ema_beta) * g_ms
        tl.store(v_row_ptr + row, v_new)
        s = tl.where(mask, g * tl.rsqrt(v_new * inv_v_bc + 1e-16), 0.0)

        # 3) Int8 stochastic-rounding momentum (GPU Philox PRNG!)
        mq_old = tl.load(mom_q_ptr + row * stride_m + offs_k, mask=mask, other=0).to(tl.float32)
        msc_old = tl.load(mom_sc_ptr + row).to(tl.float32)
        mf = tl.where(mask, mom_beta * (mq_old * msc_old) + (1.0 - mom_beta) * s, 0.0)
        amax = tl.maximum(1e-7, tl.max(tl.abs(mf), axis=0))
        sc_new = amax / 127.0
        tl.store(mom_sc_ptr + row, sc_new)

        q_cont = mf / sc_new
        q_fl = tl.floor(q_cont)
        u_m = tl.rand(rng_seed, row * BLOCK_K + offs_k)
        q_int_f = tl.minimum(tl.maximum(q_fl + tl.where(u_m < (q_cont - q_fl), 1.0, 0.0), -127.0), 127.0)
        q_int_i8 = q_int_f.to(tl.int8)
        tl.store(mom_q_ptr + row * stride_m + offs_k, q_int_i8, mask=mask)
        s = tl.where(mask, (q_int_i8.to(tl.float32) * sc_new) * inv_mom_bc, 0.0)

        # 4) No-PE3 per-row unit-RMS + smooth 3*tanh(s/3) saturation
        row_rms = tl.sqrt(tl.maximum(1e-16, tl.sum(s * s, axis=0) * inv_k))
        s = tl.where(mask, 3.0 * tl_libdevice.tanh((s / row_rms) * (1.0 / 3.0)), 0.0)
        # Sanitize NaN/Inf defensively
        s = tl.where(s == s, s, 0.0)

        # 5) Generalized Exponential Morris conviction-counter update
        sf = tl.load(fsm_ptr + row * stride_f + offs_k, mask=mask, other=0).to(tl.int32)
        abs_sf = tl.abs(sf)
        am = abs_sf.to(tl.float32)

        if IS_TERNARY:
            if deadband_ratio < 0.0:
                if morris_alpha < -1e-6:
                    b_neg = -morris_alpha
                    nhat = (tl.exp(tl.minimum(b_neg * am, 40.0)) - 1.0) / b_neg
                    avg_nhat = tl.sum(tl.where(mask, nhat, 0.0), axis=0) * inv_k
                    y_pos = tl.maximum(0.0, (-deadband_ratio) * avg_nhat)
                    z_f = tl_libdevice.log1p(b_neg * y_pos) / b_neg
                elif morris_alpha > 1e-6:
                    nhat = am + 0.5 * morris_alpha * am * tl.maximum(0.0, am - 1.0)
                    avg_nhat = tl.sum(tl.where(mask, nhat, 0.0), axis=0) * inv_k
                    y_pos = tl.maximum(0.0, (-deadband_ratio) * avg_nhat)
                    c_q = 1.0 - 0.5 * morris_alpha
                    quad = (-c_q + tl.sqrt(tl.maximum(0.0, c_q * c_q + 2.0 * morris_alpha * y_pos))) / morris_alpha
                    z_f = tl.where(y_pos <= 1.0, y_pos, quad)
                else:
                    avg_am = tl.sum(tl.where(mask, am, 0.0), axis=0) * inv_k
                    z_f = (-deadband_ratio) * avg_am
            elif deadband_ratio > 0.0:
                avg_am = tl.sum(tl.where(mask, am, 0.0), axis=0) * inv_k
                z_f = deadband_ratio * avg_am
            else:
                z_f = 4.0
            z_row = tl.minimum(tl.maximum(tl_libdevice.rint(z_f).to(tl.int32), z_lo), z_hi)
            eff_mag = tl.maximum(0, abs_sf - z_row).to(tl.float32)
        else:
            z_row = 0
            eff_mag = am

        if morris_alpha < 0.0:
            sdamp = tl.exp(tl.maximum(morris_alpha * eff_mag, -40.0))
        elif morris_alpha > 0.0:
            sdamp = 1.0 / (1.0 + morris_alpha * eff_mag)
        else:
            sdamp = tl.full((BLOCK_K,), 1.0, dtype=tl.float32)

        eff = tl.abs(s) - noise_th
        active = mask & (eff > 0.0)
        prob = tl.where(active, tl.minimum(tl.maximum(step_rate * sdamp * eff, 0.0), tl.cast(multi_step_max, tl.float32)), 0.0)
        n_fl = tl.floor(prob).to(tl.int32)
        rem = prob - n_fl.to(tl.float32)
        u_s = tl.rand(rng_seed + 1, row * BLOCK_K + offs_k)
        n_st = tl.minimum(tl.maximum(n_fl + tl.where(u_s < rem, 1, 0), 0), multi_step_max)
        sd = tl.where(s > 0.0, -1, 1)
        sf_new = tl.minimum(tl.maximum(tl.where(active, sf + sd * n_st, sf), -s_max), s_max)

        if HAS_DECAY:
            dp = fsm_decay * step_rate * (tl.abs(sf_new).to(tl.float32) / tl.cast(s_max, tl.float32))
            u_d = tl.rand(rng_seed + 2, row * BLOCK_K + offs_k)
            do_dec = mask & (sf_new != 0) & (u_d < dp)
            sf_new = tl.where(do_dec, sf_new + tl.where(sf_new > 0, -1, 1), sf_new)

        tl.store(fsm_ptr + row * stride_f + offs_k, sf_new, mask=mask)
        if IS_TERNARY:
            w_new = (tl.where(sf_new > z_row, 1, 0) - tl.where(sf_new < -z_row, 1, 0)).to(tl.int8)
        else:
            w_new = tl.where(sf_new >= 0, 1, -1).to(tl.int8)
        tl.store(w_ptr + row * stride_w + offs_k, w_new, mask=mask)

        row_flips = tl.sum(tl.where(mask & (w_new != w_old_i8), 1, 0), axis=0)
        if row_flips > 0:
            tl.atomic_add(flips_ptr, row_flips)

    @triton.jit
    def _notch_ema_update_kernel(
        ema_fsm_ptr,
        live_fsm_ptr,
        ema_w_ptr,
        ema_scale_ptr,
        live_scale_ptr,
        ema_bias_ptr,
        live_bias_ptr,
        K,
        stride_f,
        stride_w,
        tau,
        morris_alpha,
        deadband_ratio,
        s_max,
        z_lo,
        z_hi,
        IS_TERNARY: tl.constexpr,
        HAS_BIAS: tl.constexpr,
        BLOCK_K: tl.constexpr,
    ):
        """Single-kernel row-parallel Integer-FSM Polyak EMA + ternary deadband + 1D scale/bias."""
        row = tl.program_id(0)
        offs_k = tl.arange(0, BLOCK_K)
        mask = offs_k < K
        inv_k = 1.0 / tl.cast(K, tl.float32)

        sf_e = tl.load(ema_fsm_ptr + row * stride_f + offs_k, mask=mask, other=0).to(tl.float32)
        sf_l = tl.load(live_fsm_ptr + row * stride_f + offs_k, mask=mask, other=0).to(tl.float32)
        sf_new = tl.minimum(
            tl.maximum(tl_libdevice.rint((1.0 - tau) * sf_e + tau * sf_l).to(tl.int32), -s_max),
            s_max,
        )
        tl.store(ema_fsm_ptr + row * stride_f + offs_k, sf_new, mask=mask)

        if IS_TERNARY:
            am = tl.abs(sf_new).to(tl.float32)
            if deadband_ratio < 0.0:
                if morris_alpha < -1e-6:
                    b_neg = -morris_alpha
                    nhat = (tl.exp(tl.minimum(b_neg * am, 40.0)) - 1.0) / b_neg
                    avg_nhat = tl.sum(tl.where(mask, nhat, 0.0), axis=0) * inv_k
                    y_pos = tl.maximum(0.0, (-deadband_ratio) * avg_nhat)
                    z_f = tl_libdevice.log1p(b_neg * y_pos) / b_neg
                elif morris_alpha > 1e-6:
                    nhat = am + 0.5 * morris_alpha * am * tl.maximum(0.0, am - 1.0)
                    avg_nhat = tl.sum(tl.where(mask, nhat, 0.0), axis=0) * inv_k
                    y_pos = tl.maximum(0.0, (-deadband_ratio) * avg_nhat)
                    c_q = 1.0 - 0.5 * morris_alpha
                    quad = (-c_q + tl.sqrt(tl.maximum(0.0, c_q * c_q + 2.0 * morris_alpha * y_pos))) / morris_alpha
                    z_f = tl.where(y_pos <= 1.0, y_pos, quad)
                else:
                    avg_am = tl.sum(tl.where(mask, am, 0.0), axis=0) * inv_k
                    z_f = (-deadband_ratio) * avg_am
            elif deadband_ratio > 0.0:
                avg_am = tl.sum(tl.where(mask, am, 0.0), axis=0) * inv_k
                z_f = deadband_ratio * avg_am
            else:
                z_f = 4.0
            z_row = tl.minimum(tl.maximum(tl_libdevice.rint(z_f).to(tl.int32), z_lo), z_hi)
            w_new = (tl.where(sf_new > z_row, 1, 0) - tl.where(sf_new < -z_row, 1, 0)).to(tl.int8)
        else:
            w_new = tl.where(sf_new >= 0, 1, -1).to(tl.int8)
        tl.store(ema_w_ptr + row * stride_w + offs_k, w_new, mask=mask)

        sc_e = tl.load(ema_scale_ptr + row).to(tl.float32)
        sc_l = tl.load(live_scale_ptr + row).to(tl.float32)
        tl.store(ema_scale_ptr + row, (1.0 - tau) * sc_e + tau * sc_l)
        if HAS_BIAS:
            b_e = tl.load(ema_bias_ptr + row).to(tl.float32)
            b_l = tl.load(live_bias_ptr + row).to(tl.float32)
            tl.store(ema_bias_ptr + row, (1.0 - tau) * b_e + tau * b_l)


_RNG_SEED_CTR = 1337


def _next_rng_seed() -> int:
    global _RNG_SEED_CTR
    _RNG_SEED_CTR = (_RNG_SEED_CTR + 104729) & 0x7FFFFFFF
    return _RNG_SEED_CTR


def notch_linear_fwd_triton(
    x: torch.Tensor,
    w_int: torch.Tensor,
    scale: torch.Tensor,
    bias: Optional[torch.Tensor],
    binary_act: bool,
) -> torch.Tensor:
    orig_shape = x.shape[:-1]
    K = x.shape[-1]
    N = w_int.shape[0]
    x_2d = x.reshape(-1, K).contiguous()
    M = x_2d.shape[0]
    y_2d = torch.empty((M, N), device=x.device, dtype=torch.float32)
    w_c = w_int.contiguous()
    sc_c = scale.contiguous()
    b_c = bias.contiguous() if bias is not None else sc_c

    BLOCK_M = 64 if M >= 64 else 32
    BLOCK_N = 64 if N >= 64 else 32
    BLOCK_K = 64 if K >= 64 else 32
    grid = (triton.cdiv(M, BLOCK_M), triton.cdiv(N, BLOCK_N))
    _notch_linear_fwd_kernel[grid](
        x_2d,
        w_c,
        sc_c,
        b_c,
        y_2d,
        M,
        N,
        K,
        x_2d.stride(0),
        x_2d.stride(1),
        w_c.stride(0),
        w_c.stride(1),
        y_2d.stride(0),
        y_2d.stride(1),
        HAS_BIAS=(bias is not None),
        BINARY_ACT=binary_act,
        BLOCK_M=BLOCK_M,
        BLOCK_N=BLOCK_N,
        BLOCK_K=BLOCK_K,
        num_warps=4,
        num_stages=3,
    )
    return y_2d.to(x.dtype).reshape(*orig_shape, N)


def notch_linear_bwd_triton(
    grad_output: torch.Tensor,
    x: torch.Tensor,
    w_int: torch.Tensor,
    scale: torch.Tensor,
    binary_act: bool,
    has_bias: bool,
) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor, Optional[torch.Tensor]]:
    K = x.shape[-1]
    N = w_int.shape[0]
    dy_2d = grad_output.reshape(-1, N).contiguous()
    x_2d = x.reshape(-1, K).contiguous()
    M = dy_2d.shape[0]
    w_c = w_int.contiguous()
    sc_c = scale.contiguous()

    # 1) dx = (dy * scale) @ w_int
    dx_2d = torch.empty((M, K), device=x.device, dtype=torch.float32)
    BM_X = 128 if M >= 128 else (64 if M >= 64 else 32)
    BK_X = 64 if K >= 64 else 32
    BN_X = 64 if N >= 64 else 32
    _notch_linear_bwd_x_kernel[(triton.cdiv(M, BM_X), triton.cdiv(K, BK_X))](
        dy_2d,
        w_c,
        sc_c,
        dx_2d,
        M,
        N,
        K,
        dy_2d.stride(0),
        dy_2d.stride(1),
        w_c.stride(0),
        w_c.stride(1),
        dx_2d.stride(0),
        dx_2d.stride(1),
        BLOCK_M=BM_X,
        BLOCK_K=BK_X,
        BLOCK_N=BN_X,
        num_warps=4,
        num_stages=3,
    )

    # 2) Split-M g_unscaled = dy^T @ x_eff AND fused dscale = (g * w_int).sum(dim=1)
    BN_W = 64 if N >= 64 else 32
    BK_W = 64 if K >= 64 else 32
    BM_W = 64 if M >= 64 else 32
    SPLIT_M = 4 if M >= 1024 else 1
    g_unscaled = (
        torch.empty((N, K), device=x.device, dtype=torch.float32)
        if SPLIT_M == 1
        else torch.zeros((N, K), device=x.device, dtype=torch.float32)
    )
    dscale = torch.zeros((N,), device=x.device, dtype=torch.float32)
    _notch_linear_bwd_w_dscale_splitm_kernel[(triton.cdiv(N, BN_W), triton.cdiv(K, BK_W), SPLIT_M)](
        dy_2d,
        x_2d,
        w_c,
        g_unscaled,
        dscale,
        M,
        N,
        K,
        dy_2d.stride(0),
        dy_2d.stride(1),
        x_2d.stride(0),
        x_2d.stride(1),
        w_c.stride(0),
        w_c.stride(1),
        g_unscaled.stride(0),
        g_unscaled.stride(1),
        1.0,
        BINARY_ACT=binary_act,
        SPLIT_M=SPLIT_M,
        ACCUM_DIRECT=False,
        BLOCK_N=BN_W,
        BLOCK_K=BK_W,
        BLOCK_M=BM_W,
        num_warps=4,
        num_stages=3,
    )

    dbias = dy_2d.to(torch.float32).sum(dim=0).to(scale.dtype) if has_bias else None
    return dx_2d.to(grad_output.dtype).reshape_as(x), g_unscaled, dscale.to(scale.dtype), dbias


def notch_linear_bwd_direct_accum_triton(
    grad_output: torch.Tensor,
    x: torch.Tensor,
    w_int: torch.Tensor,
    scale: torch.Tensor,
    grad_accum: torch.Tensor,
    accum_scale: float,
    binary_act: bool,
    has_bias: bool,
) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
    """Fused backward that directly atomic-adds `g_unscaled * accum_scale` into `grad_accum` (zero alloc!)."""
    K = x.shape[-1]
    N = w_int.shape[0]
    dy_2d = grad_output.reshape(-1, N).contiguous()
    x_2d = x.reshape(-1, K).contiguous()
    M = dy_2d.shape[0]
    w_c = w_int.contiguous()
    sc_c = scale.contiguous()

    dx_2d = torch.empty((M, K), device=x.device, dtype=torch.float32)
    BM_X = 128 if M >= 128 else (64 if M >= 64 else 32)
    BK_X = 64 if K >= 64 else 32
    BN_X = 64 if N >= 64 else 32
    _notch_linear_bwd_x_kernel[(triton.cdiv(M, BM_X), triton.cdiv(K, BK_X))](
        dy_2d,
        w_c,
        sc_c,
        dx_2d,
        M,
        N,
        K,
        dy_2d.stride(0),
        dy_2d.stride(1),
        w_c.stride(0),
        w_c.stride(1),
        dx_2d.stride(0),
        dx_2d.stride(1),
        BLOCK_M=BM_X,
        BLOCK_K=BK_X,
        BLOCK_N=BN_X,
        num_warps=4,
        num_stages=3,
    )

    BN_W = 64 if N >= 64 else 32
    BK_W = 64 if K >= 64 else 32
    BM_W = 64 if M >= 64 else 32
    SPLIT_M = 4 if M >= 1024 else 1
    dscale = torch.zeros((N,), device=x.device, dtype=torch.float32)
    _notch_linear_bwd_w_dscale_splitm_kernel[(triton.cdiv(N, BN_W), triton.cdiv(K, BK_W), SPLIT_M)](
        dy_2d,
        x_2d,
        w_c,
        grad_accum,
        dscale,
        M,
        N,
        K,
        dy_2d.stride(0),
        dy_2d.stride(1),
        x_2d.stride(0),
        x_2d.stride(1),
        w_c.stride(0),
        w_c.stride(1),
        grad_accum.stride(0),
        grad_accum.stride(1),
        float(accum_scale),
        BINARY_ACT=binary_act,
        SPLIT_M=SPLIT_M,
        ACCUM_DIRECT=True,
        BLOCK_N=BN_W,
        BLOCK_K=BK_W,
        BLOCK_M=BM_W,
        num_warps=4,
        num_stages=3,
    )

    dbias = dy_2d.to(torch.float32).sum(dim=0).to(scale.dtype) if has_bias else torch.empty((0,), device=x.device, dtype=scale.dtype)
    return dx_2d.to(grad_output.dtype).reshape_as(x), dscale.to(scale.dtype), dbias


# ── torch.compile / CUDA-Graph-Compatible Custom Ops for PureBitLinear ───────
if hasattr(torch, "library") and hasattr(torch.library, "custom_op"):

    @torch.library.custom_op("notch::bit_linear_bwd", mutates_args=("grad_accum", "grad_accum_n"))
    def _op_bit_linear_bwd(
        grad_output: torch.Tensor,
        x: torch.Tensor,
        w_int: torch.Tensor,
        scale: torch.Tensor,
        grad_accum: torch.Tensor,
        grad_accum_n: torch.Tensor,
        accum_scale: float,
        binary_act: bool,
        has_bias: bool,
    ) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        dx, dscale, dbias = notch_linear_bwd_direct_accum_triton(
            grad_output, x, w_int, scale, grad_accum, accum_scale, binary_act, has_bias
        )
        if accum_scale > 0.0:
            grad_accum_n.add_(1)
        return dx, dscale, dbias

    @_op_bit_linear_bwd.register_fake
    def _op_bit_linear_bwd_fake(
        grad_output: torch.Tensor,
        x: torch.Tensor,
        w_int: torch.Tensor,
        scale: torch.Tensor,
        grad_accum: torch.Tensor,
        grad_accum_n: torch.Tensor,
        accum_scale: float,
        binary_act: bool,
        has_bias: bool,
    ) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        dx = torch.empty_like(x)
        dscale = torch.empty_like(scale)
        dbias = torch.empty_like(scale) if has_bias else torch.empty((0,), device=x.device, dtype=scale.dtype)
        return dx, dscale, dbias

    @torch.library.custom_op("notch::bit_linear", mutates_args=())
    def _op_bit_linear(
        x: torch.Tensor,
        scale: torch.Tensor,
        bias: Optional[torch.Tensor],
        w_int: torch.Tensor,
        grad_accum: torch.Tensor,
        grad_accum_n: torch.Tensor,
        accum_scale: float,
        binary_act: bool,
    ) -> torch.Tensor:
        return notch_linear_fwd_triton(x, w_int, scale, bias, binary_act)

    @_op_bit_linear.register_fake
    def _op_bit_linear_fake(
        x: torch.Tensor,
        scale: torch.Tensor,
        bias: Optional[torch.Tensor],
        w_int: torch.Tensor,
        grad_accum: torch.Tensor,
        grad_accum_n: torch.Tensor,
        accum_scale: float,
        binary_act: bool,
    ) -> torch.Tensor:
        return torch.empty((*x.shape[:-1], w_int.shape[0]), device=x.device, dtype=x.dtype)

    def _op_bit_linear_setup_ctx(ctx, inputs, output):
        x, scale, bias, w_int, grad_accum, grad_accum_n, accum_scale, binary_act = inputs
        ctx.save_for_backward(x, scale, w_int, grad_accum, grad_accum_n)
        ctx.has_bias = bias is not None
        ctx.accum_scale = float(accum_scale)
        ctx.binary_act = bool(binary_act)

    def _op_bit_linear_autograd_bwd(ctx, grad_output):
        x, scale, w_int, grad_accum, grad_accum_n = ctx.saved_tensors
        dx, dscale, dbias = _op_bit_linear_bwd(
            grad_output,
            x,
            w_int,
            scale,
            grad_accum,
            grad_accum_n,
            ctx.accum_scale,
            ctx.binary_act,
            ctx.has_bias,
        )
        return dx, dscale, (dbias if ctx.has_bias else None), None, None, None, None, None

    _op_bit_linear.register_autograd(_op_bit_linear_autograd_bwd, setup_context=_op_bit_linear_setup_ctx)
    HAS_COMPILE_CUSTOM_OP = True
else:
    HAS_COMPILE_CUSTOM_OP = False


def notch_bit_linear_compiled(
    x: torch.Tensor,
    scale: torch.Tensor,
    bias: Optional[torch.Tensor],
    w_int: torch.Tensor,
    grad_accum: torch.Tensor,
    grad_accum_n: torch.Tensor,
    accum_scale: float,
    binary_act: bool,
) -> torch.Tensor:
    return _op_bit_linear(x, scale, bias, w_int, grad_accum, grad_accum_n, accum_scale, binary_act)


@torch.no_grad()
def notch_morris_commit_triton(
    g_accum: torch.Tensor,
    grad_accum_n: int,
    w_int: torch.Tensor,
    fsm: torch.Tensor,
    mom_q: torch.Tensor,
    mom_sc: torch.Tensor,
    v_row: torch.Tensor,
    scale: torch.Tensor,
    *,
    is_ternary: bool,
    step_rate: float,
    ema_beta: float,
    mom_beta: float,
    inv_v_bc: float,
    inv_mom_bc: float,
    noise_th: float,
    fsm_decay: float,
    morris_alpha: float,
    deadband_ratio: float,
    s_max: int,
    z_lo: int,
    z_hi: int,
    multi_step_max: int,
    flips_out: Optional[torch.Tensor] = None,
    zero_grad_after: bool = False,
) -> int:
    N, K = w_int.shape
    BLOCK_K = triton.next_power_of_2(K)
    assert BLOCK_K <= 4096, f"K={K} exceeds single-row Triton SRAM kernel limit"
    flips = flips_out if flips_out is not None else torch.zeros((1,), device=w_int.device, dtype=torch.int32)
    g_c = g_accum if g_accum.is_contiguous() else g_accum.contiguous()
    num_warps = 4 if BLOCK_K <= 512 else 8
    _notch_morris_commit_kernel[(N,)](
        g_c,
        w_int,
        fsm,
        mom_q,
        mom_sc,
        v_row,
        scale,
        flips,
        K,
        g_c.stride(0),
        w_int.stride(0),
        fsm.stride(0),
        mom_q.stride(0),
        1.0 / float(grad_accum_n),
        float(step_rate),
        float(ema_beta),
        float(mom_beta),
        float(inv_v_bc),
        float(inv_mom_bc),
        float(noise_th),
        float(fsm_decay),
        float(morris_alpha),
        float(deadband_ratio),
        int(s_max),
        int(z_lo),
        int(z_hi),
        int(multi_step_max),
        _next_rng_seed(),
        IS_TERNARY=is_ternary,
        HAS_DECAY=(fsm_decay > 0.0),
        ZERO_GRAD_AFTER=(zero_grad_after and (g_c is g_accum)),
        BLOCK_K=BLOCK_K,
        num_warps=num_warps,
    )
    if flips_out is not None:
        return 0
    return int(flips.item())


@torch.no_grad()
def notch_ema_update_triton(
    ema_fsm: torch.Tensor,
    live_fsm: torch.Tensor,
    ema_w: torch.Tensor,
    ema_scale: torch.Tensor,
    live_scale: torch.Tensor,
    ema_bias: Optional[torch.Tensor],
    live_bias: Optional[torch.Tensor],
    *,
    tau: float,
    is_ternary: bool,
    morris_alpha: float,
    deadband_ratio: float,
    s_max: int,
    z_lo: int,
    z_hi: int,
) -> None:
    N, K = ema_w.shape
    BLOCK_K = triton.next_power_of_2(K)
    assert BLOCK_K <= 4096
    has_bias = ema_bias is not None and live_bias is not None
    eb = ema_bias if has_bias else ema_scale
    lb = live_bias if has_bias else live_scale
    num_warps = 4 if BLOCK_K <= 512 else 8
    _notch_ema_update_kernel[(N,)](
        ema_fsm,
        live_fsm,
        ema_w,
        ema_scale,
        live_scale,
        eb,
        lb,
        K,
        ema_fsm.stride(0),
        ema_w.stride(0),
        float(tau),
        float(morris_alpha),
        float(deadband_ratio),
        int(s_max),
        int(z_lo),
        int(z_hi),
        IS_TERNARY=is_ternary,
        HAS_BIAS=has_bias,
        BLOCK_K=BLOCK_K,
        num_warps=num_warps,
    )

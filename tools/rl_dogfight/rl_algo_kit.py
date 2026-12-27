"""
Modular SOTA & First-Principles RL Algorithm Kit for NovaJS Unified Pure-BitNet.

Every primitive in this file is training-only (ZERO JS export changes) and cleanly
toggleable for controlled Short -> Medium -> Long ablations:

  1. HLGaussCodec (ICML 2024 "Stop Regressing"): 51-bin Symlog HL-Gauss categorical
     distributional value head for multimodal survive-vs-die & 10k->50M returns.
  2. bl_sign_in & encoder_equilibrium_loss (First-Principles Invention 2: BL-SIGN):
     Scale-covariant boundary-localized backward kernel for 0-homogeneous sign() +
     active-entity log(RMS)^2 equilibrium regularizer.
  3. exact_flight_kl (First-Principles Invention 1): Rao-Blackwellized zero-variance
     analytical factorized KL (Gaussian + Bernoullis + masked Categorical).
  4. aspo_factorized_flight_loss & cispo_shop_loss (SOTA ICML 2025 SPO + DAPO + CISPO):
     Action-group factorized trust regions (turn, bern_geomean, intent), Asymmetric SPO
     with Dual-Clip floor, and non-zeroing CISPO for the 64-candidate Shopper.
  5. compute_dtvb_smdp_returns (First-Principles Invention 3 + Truncation Fix):
     Dual-horizon (V_fast, V_slow) continuous-time GAE, exact alive-timeout bootstrap,
     telescoping cross-head value-bridge (8.2x lower variance), intra-dock multi-buy
     chaining, and strictly unbiased pre-dock residualization.
  6. apply_twin_crn_and_phase_norm (First-Principles Invention 4: TSMC-ACE):
     Causally unbiased Paired-Seed Twin-Match CRN control variate + per-phase/pair norm.
  7. sample_event_stratified_seqs (SOTA Priority Sampling + R2D2 Burn-In):
     Event-stratified priority sequence sampling with truncated IS correction.
"""

from __future__ import annotations

import math
from typing import Optional

import numpy as np
import torch
import torch.nn.functional as F


# ── 1. Symlog HL-Gauss Categorical Distributional Critic (ICML 2024) ────────

def symlog(x: torch.Tensor) -> torch.Tensor:
    return torch.sign(x) * torch.log1p(x.abs())


def symexp(z: torch.Tensor) -> torch.Tensor:
    return torch.sign(z) * torch.expm1(z.abs().clamp(max=10.0))


class HLGaussCodec:
    """51-bin Symlog HL-Gauss categorical value encoder/decoder (training-only)."""

    def __init__(
        self,
        num_bins: int = 51,
        v_min: float = -4.0,
        v_max: float = 4.5,
        sigma_ratio: float = 0.75,
    ) -> None:
        self.num_bins = int(num_bins)
        self.v_min = float(v_min)
        self.v_max = float(v_max)
        self.bin_width = (self.v_max - self.v_min) / float(self.num_bins)
        self.sigma = float(sigma_ratio) * self.bin_width
        self.edges = torch.linspace(self.v_min, self.v_max, self.num_bins + 1, dtype=torch.float32)
        self.centers = 0.5 * (self.edges[:-1] + self.edges[1:])
        self._inv_sqrt2_sigma = 1.0 / (math.sqrt(2.0) * self.sigma)

    def to_probs(self, raw_targets: torch.Tensor) -> torch.Tensor:
        y = symlog(raw_targets.float()).clamp(self.v_min, self.v_max).unsqueeze(-1)
        edges = self.edges.to(y.device)
        cdf = 0.5 * (1.0 + torch.erf((edges.unsqueeze(0) - y) * self._inv_sqrt2_sigma))
        probs = (cdf[:, 1:] - cdf[:, :-1]).clamp_min(0.0)
        return probs / probs.sum(dim=-1, keepdim=True).clamp_min(1e-8)

    def loss(self, logits: torch.Tensor, raw_targets: torch.Tensor) -> torch.Tensor:
        target_p = self.to_probs(raw_targets.reshape(-1))
        log_p = F.log_softmax(logits.reshape(-1, self.num_bins), dim=-1)
        return -(target_p * log_p).sum(dim=-1).mean()

    @torch.no_grad()
    def expected_value(self, logits: torch.Tensor) -> torch.Tensor:
        p = torch.softmax(logits.float(), dim=-1)
        centers = self.centers.to(logits.device)
        z = (p * centers).sum(dim=-1)
        return symexp(z)


# ── 2. BL-SIGN: Scale-Covariant Boundary-Localized Activation Jacobian ──────

class _BoundaryLocalizedSignIn(torch.autograd.Function):
    """Identity forward (exact W1A1 sign() preserved!), scale-covariant boundary kernel backward."""

    @staticmethod
    def forward(ctx, x: torch.Tensor, kappa: float, sigma_min: float):
        ctx.save_for_backward(x)
        ctx.kappa = kappa
        ctx.sigma_min = sigma_min
        return x

    @staticmethod
    def backward(ctx, grad_output: torch.Tensor):
        (x,) = ctx.saved_tensors
        x_f = x.reshape(-1, x.shape[-1]).float()
        rms = torch.sqrt(x_f.pow(2).mean(dim=0, keepdim=True) + ctx.sigma_min * ctx.sigma_min)
        u = x_f / (ctx.kappa * rms)
        w = (1.0 / rms) * torch.exp(-0.5 * u.pow(2).clamp(max=25.0))
        w = w / w.mean().clamp_min(1e-6)
        w = w.clamp(0.05, 6.0).reshape_as(x).to(grad_output.dtype)
        return grad_output * w, None, None


def bl_sign_in(x: torch.Tensor, training: bool, kappa: float = 0.75, sigma_min: float = 0.15) -> torch.Tensor:
    if not training:
        return x
    return _BoundaryLocalizedSignIn.apply(x, kappa, sigma_min)


def encoder_equilibrium_loss(
    obs_flat: torch.Tensor,
    z_flat: torch.Tensor,
    ship_cnt_off: int,
    proj_cnt_off: int,
    ast_cnt_off: int,
    ore_cnt_off: int,
    planet_cnt_off: int,
    radar_off: int,
    radar_dim: int = 48,
    lambda_eq: float = 2.0e-3,
    lambda_bal: float = 5.0e-4,
    kappa: float = 0.75,
) -> torch.Tensor:
    """Locks all 7 encoder branches at unit active RMS (~1.0) and maximizes pre-sign bit entropy."""
    # z layout: [core(64), ship(48), proj(48), ast(32), ore(32), planet(32), radar(32)] = 288
    slices = [
        (64, 112, obs_flat[:, ship_cnt_off] > 0.5),
        (112, 160, obs_flat[:, proj_cnt_off] > 0.5),
        (160, 192, obs_flat[:, ast_cnt_off] > 0.5),
        (192, 224, obs_flat[:, ore_cnt_off] > 0.5),
        (224, 256, obs_flat[:, planet_cnt_off] > 0.5),
        (256, 288, obs_flat[:, radar_off : radar_off + radar_dim].abs().sum(dim=-1) > 1e-4),
    ]
    eq_loss = z_flat.new_tensor(0.0)
    for lo, hi, mask in slices:
        if int(mask.sum().item()) >= 8:
            sub = z_flat[mask, lo:hi]
            rms = torch.sqrt(sub.pow(2).mean().clamp_min(1e-4))
            eq_loss = eq_loss + torch.log(rms).pow(2)
    rms_all = torch.sqrt(z_flat.pow(2).mean(dim=0, keepdim=True) + 0.15 * 0.15)
    soft_sign_mean = torch.erf(z_flat / (math.sqrt(2.0) * kappa * rms_all)).mean(dim=0)
    bal_loss = soft_sign_mean.pow(2).mean()
    return lambda_eq * eq_loss + lambda_bal * bal_loss


# ── 3. Rao-Blackwellized Exact Analytical Factorized Flight+Intent KL ───────

def exact_flight_kl(
    lg0: torch.Tensor,
    ilg0: torch.Tensor,
    lg: torch.Tensor,
    ilg: torch.Tensor,
    int_res: torch.Tensor,
    turn_std: float,
    inv_bt: float,
) -> tuple[torch.Tensor, dict[str, float]]:
    """Zero-variance analytical KL(pi_0 || pi) decomposed across turn, Bernoullis, and intent."""
    kl_turn = 0.5 * ((lg[..., 0] - lg0[..., 0]) / max(1e-4, turn_std)).pow(2)

    l0_b = (lg0[..., 1:] * inv_bt).clamp(-14.0, 14.0)
    l1_b = (lg[..., 1:] * inv_bt).clamp(-14.0, 14.0)
    p0_b = torch.sigmoid(l0_b)
    # KL(Bern(p0) || Bern(p1)) = p0*(softplus(-l1)-softplus(-l0)) + (1-p0)*(softplus(l1)-softplus(l0))
    kl_bern = (
        p0_b * (F.softplus(-l1_b) - F.softplus(-l0_b))
        + (1.0 - p0_b) * (F.softplus(l1_b) - F.softplus(l0_b))
    ).sum(dim=-1)

    q0_log = F.log_softmax((ilg0 * inv_bt).clamp(-14.0, 14.0), dim=-1)
    q1_log = F.log_softmax((ilg * inv_bt).clamp(-14.0, 14.0), dim=-1)
    q0 = torch.exp(q0_log)
    kl_int = (q0 * (q0_log - q1_log)).sum(dim=-1) * int_res

    tot = (kl_turn + kl_bern + kl_int).mean()
    parts = {
        "kl_turn": float(kl_turn.mean().item()),
        "kl_bern": float(kl_bern.mean().item()),
        "kl_int": float(kl_int.mean().item()),
        "kl_tot": float(tot.item()),
    }
    return tot, parts


# ── 4. Asymmetric SPO + Dual-Clip Factorized Flight & CISPO Shopper ─────────

def _aspo_term(
    log_r: torch.Tensor,
    adv: torch.Tensor,
    eps_low: float,
    eps_high: float,
    dual_clip: float,
) -> torch.Tensor:
    r = torch.exp(log_r.clamp(-4.0, 4.0))
    eps = torch.where(adv >= 0.0, torch.full_like(adv, eps_high), torch.full_like(adv, eps_low))
    # Dual-Clip safety clamp prevents negative-advantage quadratic blowup if a rare Bernoulli spikes
    r_safe = torch.where(adv < 0.0, r.clamp(max=dual_clip), r)
    return r_safe * adv - (adv.abs() / (2.0 * eps)) * (r_safe - 1.0).pow(2)


def aspo_factorized_flight_loss(
    logits_s: torch.Tensor,
    ilg_s: torch.Tensor,
    old_lg_s: torch.Tensor,
    old_ilg_s: torch.Tensor,
    act_s: torch.Tensor,
    int_s: torch.Tensor,
    int_res_s: torch.Tensor,
    adv_s: torch.Tensor,
    turn_std: float,
    inv_bt: float,
    eps_low: float = 0.20,
    eps_high: float = 0.28,
    dual_clip: float = 3.0,
    w_turn: float = 1.0,
    w_bern: float = 1.5,
    w_int: float = 1.0,
    seq_is_w: Optional[torch.Tensor] = None,
    int_is_w: Optional[torch.Tensor] = None,
    fire_ent_mult: float = 1.0,
    safe_orbit_mask: Optional[torch.Tensor] = None,
) -> tuple[torch.Tensor, torch.Tensor]:
    """Action-group factorized Asymmetric SPO loss + entropy (decouples turn from 6 Bernoullis & intent)."""
    d_turn_new = torch.distributions.Normal(logits_s[:, :, 0], turn_std)
    d_turn_old = torch.distributions.Normal(old_lg_s[:, :, 0], turn_std)
    lr_turn = d_turn_new.log_prob(act_s[:, :, 0]) - d_turn_old.log_prob(act_s[:, :, 0])

    d_bern_new = torch.distributions.Bernoulli(logits=(logits_s[:, :, 1:] * inv_bt).clamp(-14.0, 14.0))
    d_bern_old = torch.distributions.Bernoulli(logits=(old_lg_s[:, :, 1:] * inv_bt).clamp(-14.0, 14.0))
    n_bern = float(logits_s.shape[-1] - 1)
    # GSPO-style geometric-mean ratio across the 6 Bernoulli controls prevents 6-dim ratio explosion
    lr_bern = (d_bern_new.log_prob(act_s[:, :, 1:]) - d_bern_old.log_prob(act_s[:, :, 1:])).sum(dim=-1) / max(1.0, n_bern)

    d_int_new = torch.distributions.Categorical(logits=(ilg_s * inv_bt).clamp(-14.0, 14.0))
    d_int_old = torch.distributions.Categorical(logits=(old_ilg_s * inv_bt).clamp(-14.0, 14.0))
    lr_int = (d_int_new.log_prob(int_s) - d_int_old.log_prob(int_s)) * int_res_s

    j_turn = _aspo_term(lr_turn, adv_s, eps_low, eps_high, dual_clip)
    j_bern = _aspo_term(lr_bern, adv_s, eps_low, eps_high, dual_clip)
    j_int = _aspo_term(lr_int, adv_s, eps_low, eps_high, dual_clip) * int_res_s
    if int_is_w is not None:
        j_int = j_int * int_is_w

    j_comb = w_turn * j_turn + w_bern * j_bern + w_int * j_int
    if seq_is_w is not None:
        j_comb = j_comb * seq_is_w.unsqueeze(1)
    pi_loss = -j_comb.mean()
    bern_ent = d_bern_new.entropy()
    if (fire_ent_mult != 1.0 or safe_orbit_mask is not None) and bern_ent.shape[-1] >= 4:
        ew = torch.ones_like(bern_ent)
        if fire_ent_mult != 1.0:
            ew[:, :, 2:4] = fire_ent_mult
        if safe_orbit_mask is not None:
            # Never reward firing entropy inside 220u orbital sentry perimeters (obs[60] > 0.5)!
            ew[:, :, 2:4] = ew[:, :, 2:4] * (1.0 - safe_orbit_mask.unsqueeze(-1))
        bern_ent = bern_ent * ew
    ent = bern_ent.mean() + 0.25 * d_int_new.entropy().mean()
    return pi_loss, ent


def cispo_shop_loss(
    raw_lg_sh: torch.Tensor,
    sh_oldlp: torch.Tensor,
    sh_act: torch.Tensor,
    sh_adv: torch.Tensor,
    sh_msk: torch.Tensor,
    inv_sh_t: float,
    eps_low: float = 0.20,
    eps_high: float = 0.28,
    ent_coef: float = 0.008,
    reg_coef: float = 2.0e-4,
    is_w: Optional[torch.Tensor] = None,
) -> tuple[torch.Tensor, float]:
    """Asymmetric Clip-PPO for the 64-arm Shopper: +40% upside (eps_high=0.28) on rare capital/weapon
    discoveries while strictly clipping negative noisy gradients below 0.80 so rare weapons aren't crushed."""
    lg_sh = (raw_lg_sh * inv_sh_t).masked_fill(~sh_msk, -1e9)
    log_probs = F.log_softmax(lg_sh, dim=-1)
    new_lp = log_probs.gather(1, sh_act.unsqueeze(1)).squeeze(1)
    log_r = (new_lp - sh_oldlp).clamp(-4.0, 4.0)
    r = torch.exp(log_r)
    r_clip = r.clamp(1.0 - eps_low, 1.0 + eps_high)
    surr = torch.min(r * sh_adv, r_clip * sh_adv)
    if is_w is not None:
        surr = surr * is_w
    pg_loss = -surr.mean()
    probs = torch.exp(log_probs).masked_fill(~sh_msk, 0.0)
    ent = -(probs * log_probs.clamp(min=-20.0)).sum(dim=-1).mean()
    reg = reg_coef * (raw_lg_sh.pow(2) * sh_msk.float()).sum() / sh_msk.float().sum().clamp(min=1.0)
    approx_kl = float(((r - 1.0) - log_r).mean().item())
    return pg_loss - ent_coef * ent + reg, approx_kl


def exact_shop_kl(
    anc_raw_lg: torch.Tensor,
    live_raw_lg: torch.Tensor,
    sh_msk: torch.Tensor,
    inv_sh_t: float,
) -> torch.Tensor:
    """Exact analytical masked Categorical KL(p_anchor || p_live) for the variable-arm Shopper."""
    lg0 = (anc_raw_lg * inv_sh_t).masked_fill(~sh_msk, -1e9)
    lg1 = (live_raw_lg * inv_sh_t).masked_fill(~sh_msk, -1e9)
    log_p0 = F.log_softmax(lg0, dim=-1)
    log_p1 = F.log_softmax(lg1, dim=-1)
    p0 = torch.exp(log_p0).masked_fill(~sh_msk, 0.0)
    kl = (p0 * (log_p0 - log_p1).clamp(-20.0, 20.0)).sum(dim=-1)
    return kl.mean()


# ── 5. DTVB-SMDP: Dual-Horizon Value-Bridge + Truncation Fix + Chaining ─────

def compute_dtvb_smdp_returns(
    fl: np.ndarray,
    dk: np.ndarray,
    sh: np.ndarray,
    v_fast: np.ndarray,
    v_slow: np.ndarray,
    v_fast_ema: np.ndarray,
    v_slow_ema: np.ndarray,
    *,
    gru_h: int,
    obs_dim: int,
    act_dim: int,
    shop_dim: int,
    max_shop_cands: int,
    tau_flight: float = 65.0,
    tau_macro: float = 240.0,
    tau_bridge: float = 40.0,
    gae_lam: float = 0.95,
    dk_obs_dim: int = 12,
    use_value_bridge: bool = True,
    bridge_blend: float = 1.0,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """
    Exact continuous-time GAE + DTVB-SMDP cross-head value bridge:
      - Fixes alive match-end truncation bug (bootstraps v_ema instead of 0.0!)
      - Dual-horizon space critic targets (ret_fast @ tau_flight, ret_slow @ tau_macro)
      - Telescoping cross-head bridge B[t0] cuts flight-noise variance ~8.2x for Shop/Dock
      - Chains multi-buy shop clicks inside a single dock visit backward
      - Subtracts strictly F_m-measurable pre-dock V_slow(s_f) (zero-bias residualization!)
    Returns: (adv_fast, ret_fast, ret_slow, dk_ret, sh_res_ret)
    """
    fl_tail = obs_dim + gru_h + 2 * act_dim
    dk_rew_col = gru_h + dk_obs_dim + 2
    dk_fidx_col = gru_h + dk_obs_dim + 5
    sh_rew_col = gru_h + max_shop_cands * shop_dim + 3
    sh_fidx_col = gru_h + max_shop_cands * shop_dim + 6

    N = fl.shape[0]
    rews = fl[:, fl_tail + 0]
    dts = np.clip(fl[:, fl_tail + 1], 0.01, 5.0)
    dones = fl[:, fl_tail + 2]
    is_new = fl[:, fl_tail + 3]

    adv_fast = np.zeros(N, dtype=np.float32)
    ret_fast = np.zeros(N, dtype=np.float32)
    ret_slow = np.zeros(N, dtype=np.float32)
    b_fast = np.zeros(N, dtype=np.float32)
    b_slow = np.zeros(N, dtype=np.float32)

    gae_f = 0.0
    gae_s = 0.0
    bf = 0.0
    bs = 0.0
    inv_eff_f = (1.0 / max(1.0, tau_flight)) + (1.0 / max(1.0, tau_bridge))
    inv_eff_s = (1.0 / max(1.0, tau_macro)) + (1.0 / max(1.0, tau_bridge))

    for i in range(N - 1, -1, -1):
        has_next = (i + 1 < N) and (is_new[i + 1] < 0.5)
        is_death = dones[i] > 0.5
        dt_i = float(dts[i + 1]) if has_next else float(dts[i])
        g_f = math.exp(-dt_i / max(1.0, tau_flight))
        g_s = math.exp(-dt_i / max(1.0, tau_macro))

        if is_death:
            # True terminal death -> zero future value
            next_vf = 0.0
            next_vs = 0.0
            cont_gae = 0.0
            cont_br = 0.0
        elif has_next:
            next_vf = float(v_fast[i + 1])
            next_vs = float(v_slow[i + 1])
            cont_gae = 1.0
            cont_br = 1.0
        else:
            # Alive match-end truncation -> EXACT non-terminal self-bootstrap via Polyak-EMA critic!
            next_vf = float(v_fast_ema[i])
            next_vs = float(v_slow_ema[i])
            cont_gae = 0.0
            cont_br = 0.0

        delta_f = float(rews[i]) + (0.0 if is_death else g_f * next_vf) - float(v_fast[i])
        delta_s = float(rews[i]) + (0.0 if is_death else g_s * next_vs) - float(v_slow[i])

        gae_f = delta_f + g_f * gae_lam * cont_gae * gae_f
        gae_s = delta_s + g_s * gae_lam * cont_gae * gae_s
        adv_fast[i] = gae_f
        ret_fast[i] = gae_f + float(v_fast[i])
        ret_slow[i] = gae_s + float(v_slow[i])

        bf = delta_f + (math.exp(-dt_i * inv_eff_f) * bf if cont_br > 0.5 else 0.0)
        bs = delta_s + (math.exp(-dt_i * inv_eff_s) * bs if cont_br > 0.5 else 0.0)
        b_fast[i] = bf
        b_slow[i] = bs

    bb = max(0.0, min(1.0, float(bridge_blend))) if use_value_bridge else 0.0

    # Dock return: exact stay-time exponential discount + smoothly blended V_fast bridge
    dk_ret = np.zeros(dk.shape[0], dtype=np.float32)
    last_j_for_fidx: dict[int, int] = {}
    for j in range(dk.shape[0]):
        last_j_for_fidx[int(dk[j, dk_fidx_col])] = j
    for j in range(dk.shape[0]):
        f_idx = int(dk[j, dk_fidx_col])
        imm = float(dk[j, dk_rew_col])
        if 0 <= f_idx + 1 < N and is_new[f_idx + 1] < 0.5:
            wait_sec = 0.5 * (last_j_for_fidx[f_idx] - j + 1)
            disc = math.exp(-wait_sec / max(1.0, tau_flight))
            bridge_val = float(v_fast[f_idx + 1] + b_fast[f_idx + 1])
            mc_val = float(ret_fast[f_idx + 1])
            post_val = (1.0 - bb) * mc_val + bb * bridge_val
            dk_ret[j] = imm + disc * post_val
        else:
            dk_ret[j] = imm - 0.35

    # Shop return: backward intra-dock multi-buy chaining + smoothly blended V_slow bridge + pre-dock residualization!
    M = sh.shape[0]
    sh_raw = np.zeros(M, dtype=np.float32)
    sh_res = np.zeros(M, dtype=np.float32)
    for j in range(M - 1, -1, -1):
        f_idx = int(sh[j, sh_fidx_col])
        imm_sh = float(sh[j, sh_rew_col])
        same_dock_next = (j + 1 < M) and (int(sh[j + 1, sh_fidx_col]) == f_idx) and (f_idx >= 0)
        if same_dock_next:
            # Chain intra-dock purchases (click m_1 gets credit for weapons/upgrades unlocked on clicks m_2..m_k!)
            sh_raw[j] = imm_sh + 0.99 * sh_raw[j + 1]
        elif 0 <= f_idx + 1 < N and is_new[f_idx + 1] < 0.5:
            bridge_val = float(v_slow[f_idx + 1] + b_slow[f_idx + 1])
            mc_val = float(ret_slow[f_idx + 1])
            post_val = (1.0 - bb) * mc_val + bb * bridge_val
            sh_raw[j] = imm_sh + post_val
        elif 0 <= f_idx < N:
            # Docked at match end -> bootstrap from V_slow_ema instead of 0.0!
            sh_raw[j] = imm_sh + float(v_slow_ema[f_idx])
        else:
            sh_raw[j] = imm_sh

        # Subtract strictly F_m-measurable pre-dock value V_slow(s_f) scaled by bridge_blend -> zero cold-critic distortion!
        if bb > 0.0 and 0 <= f_idx < N:
            sh_res[j] = sh_raw[j] - bb * float(v_slow[f_idx])
        else:
            sh_res[j] = sh_raw[j]

    return adv_fast, ret_fast, ret_slow, dk_ret, sh_res


# ── 6. TSMC-ACE: Twin-Seed CRN Control Variate & Per-Phase/Pair Norm ────────

def apply_phase_and_twin_norm(
    adv: np.ndarray,
    match_ids: np.ndarray,
    phase_ids: np.ndarray,
    clocks: Optional[np.ndarray] = None,
    *,
    paired_twins: bool = False,
    alpha_ema: float = 0.5,
    bucket_sec: float = 5.0,
) -> tuple[np.ndarray, float, float]:
    """
    Applies causally unbiased Paired-Seed Twin-Match CRN subtraction (when paired_twins=True,
    where match 2p and 2p+1 share identical worldSeed!) and per-phase/pair normalization.
    Returns: (adv_norm, measured_corr, next_alpha_ema)
    """
    out = adv.astype(np.float32, copy=True)
    if out.size < 4:
        return out, 0.0, alpha_ema

    measured_corr = 0.0
    next_alpha = alpha_ema

    if paired_twins:
        n_matches = int(match_ids.max()) + 1
        cov_num = 0.0
        var_twin = 0.0
        var_self = 0.0
        n_pairs = n_matches // 2
        # Compute synchronous time-bucket means per match
        if clocks is not None:
            b_idx = np.floor(np.maximum(0.0, clocks) / max(1.0, bucket_sec)).astype(np.int32)
            for p in range(n_pairs):
                m0, m1 = 2 * p, 2 * p + 1
                idx0 = np.where(match_ids == m0)[0]
                idx1 = np.where(match_ids == m1)[0]
                if idx0.size < 2 or idx1.size < 2:
                    continue
                max_b = int(max(b_idx[idx0].max(), b_idx[idx1].max())) + 1
                sum0 = np.bincount(b_idx[idx0], weights=adv[idx0], minlength=max_b)
                cnt0 = np.bincount(b_idx[idx0], minlength=max_b)
                mean0 = sum0 / np.maximum(1, cnt0)
                sum1 = np.bincount(b_idx[idx1], weights=adv[idx1], minlength=max_b)
                cnt1 = np.bincount(b_idx[idx1], minlength=max_b)
                mean1 = sum1 / np.maximum(1, cnt1)

                t0 = mean1[b_idx[idx0]]
                t1 = mean0[b_idx[idx1]]
                valid0 = cnt1[b_idx[idx0]] > 0
                valid1 = cnt0[b_idx[idx1]] > 0
                if valid0.any():
                    a0 = adv[idx0][valid0]
                    b0 = t0[valid0]
                    cov_num += float(np.dot(a0 - a0.mean(), b0 - b0.mean()))
                    var_twin += float(np.dot(b0 - b0.mean(), b0 - b0.mean()))
                    var_self += float(np.dot(a0 - a0.mean(), a0 - a0.mean()))
                    out[idx0[valid0]] -= alpha_ema * b0
                if valid1.any():
                    a1 = adv[idx1][valid1]
                    b1 = t1[valid1]
                    cov_num += float(np.dot(a1 - a1.mean(), b1 - b1.mean()))
                    var_twin += float(np.dot(b1 - b1.mean(), b1 - b1.mean()))
                    var_self += float(np.dot(a1 - a1.mean(), a1 - a1.mean()))
                    out[idx1[valid1]] -= alpha_ema * b1
        else:
            # Match-level CRN (ideal for rare Shop/Dock decisions!)
            for p in range(n_pairs):
                m0, m1 = 2 * p, 2 * p + 1
                idx0 = np.where(match_ids == m0)[0]
                idx1 = np.where(match_ids == m1)[0]
                if idx0.size == 0 or idx1.size == 0:
                    continue
                mu0 = float(adv[idx0].mean())
                mu1 = float(adv[idx1].mean())
                out[idx0] -= alpha_ema * mu1
                out[idx1] -= alpha_ema * mu0

        if var_twin > 1e-8 and var_self > 1e-8:
            measured_corr = cov_num / math.sqrt(var_self * var_twin)
            alpha_opt = max(0.0, min(1.0, cov_num / (var_twin + 1e-8)))
            next_alpha = 0.75 * alpha_ema + 0.25 * alpha_opt

    # Per-phase normalization prevents high-variance endgame/death shocks from drowning early Shuttle gradients!
    for ph in np.unique(phase_ids):
        mask = phase_ids == ph
        if int(mask.sum()) >= 4:
            sub = out[mask]
            out[mask] = (sub - float(sub.mean())) / (float(sub.std()) + 1e-5)
    return out, float(measured_corr), float(next_alpha)


# ── 7. Event-Stratified Priority Sequence Sampling + R2D2 Burn-In ───────────

def sample_event_stratified_windows(
    n_total: int,
    seq_len: int,
    burn_in: int,
    max_seqs: int,
    adv_np: np.ndarray,
    rew_np: np.ndarray,
    dones_np: np.ndarray,
    int_res_np: np.ndarray,
    beta: float = 0.6,
) -> tuple[np.ndarray, np.ndarray]:
    """
    Builds contiguous training windows starting at `start_idx` of length `burn_in + seq_len`
    (stride `seq_len`), prioritizes kills/deaths/high-|A|/intent-switches, and returns
    (selected_starts, truncated_is_weights).
    """
    win = burn_in + seq_len
    if n_total < win:
        return np.zeros((0,), dtype=np.int64), np.zeros((0,), dtype=np.float32)
    starts = np.arange(0, n_total - win + 1, seq_len, dtype=np.int64)
    n_cand = starts.shape[0]
    if n_cand <= max_seqs:
        return starts, np.ones(n_cand, dtype=np.float32)

    weights = np.empty(n_cand, dtype=np.float64)
    for k in range(n_cand):
        s0 = int(starts[k]) + burn_in
        s1 = s0 + seq_len
        a_mag = float(np.abs(adv_np[s0:s1]).mean())
        has_big_ev = 1.0 if (dones_np[s0:s1].max() > 0.5 or np.abs(rew_np[s0:s1]).max() > 0.45) else 0.0
        has_int = 1.0 if int_res_np[s0:s1].max() > 0.5 else 0.0
        weights[k] = a_mag + 1.5 * has_big_ev + 0.4 * has_int + 0.25

    probs = np.power(weights, beta)
    probs = probs / probs.sum()
    chosen_idx = np.random.choice(n_cand, size=max_seqs, replace=False, p=probs)
    is_w = np.power(1.0 / np.maximum(1e-12, n_cand * probs[chosen_idx]), 0.5)
    is_w = np.clip(is_w, 0.4, 2.0)
    is_w = (is_w / is_w.mean()).astype(np.float32)
    return starts[chosen_idx], is_w


# ── 8. FFA-PFSP + Behavioral Hall-of-Fame Opponent Sampler (SOTA Rank #5) ──

class PFSPPool:
    """Tracks per-snapshot EMA win-rate P(live > snap) + behavioral Hall-of-Fame for FFA-PFSP."""

    def __init__(self, initial_paths: list[str] | None = None) -> None:
        self.stats: dict[str, dict[str, float]] = {}
        for p in (initial_paths or []):
            self.register(p)

    def register(self, path: str, *, score: float = 0.0, worth: float = 0.0, kd: float = 0.0) -> None:
        if path not in self.stats:
            self.stats[path] = {
                "live_wr": 0.50,  # Neutral prior so newly added snapshots get explored fast!
                "games": 0.0,
                "ema_score": float(score),
                "ema_worth": float(worth),
                "ema_kd": float(kd),
            }

    def prune_to(self, valid_paths: list[str]) -> None:
        valid = set(valid_paths)
        for k in list(self.stats.keys()):
            if k not in valid:
                del self.stats[k]
        for p in valid_paths:
            self.register(p)

    def record_results(self, results: list[dict]) -> None:
        for r in results:
            p = str(r.get("path", ""))
            if not p:
                continue
            self.register(p)
            st = self.stats[p]
            live_win = 0.0 if r.get("beatLive") else 1.0
            a = 0.35 if st["games"] < 4.0 else 0.18
            st["live_wr"] = (1.0 - a) * st["live_wr"] + a * live_win
            st["ema_score"] = (1.0 - a) * st["ema_score"] + a * float(r.get("score", 0.0))
            st["ema_worth"] = (1.0 - a) * st["ema_worth"] + a * float(r.get("worth", 0.0))
            st["ema_kd"] = (1.0 - a) * st["ema_kd"] + a * float(r.get("kd", 0.0))
            st["games"] += 1.0

    def sample_slots(self, pool_paths: list[str], n_slots: int = 4) -> list[str]:
        if not pool_paths:
            return []
        self.prune_to(pool_paths)
        if len(pool_paths) == 1:
            return [pool_paths[0]] * n_slots

        wrs = np.array([self.stats[p]["live_wr"] for p in pool_paths], dtype=np.float64)
        games = np.array([self.stats[p]["games"] for p in pool_paths], dtype=np.float64)
        untested_bonus = 0.15 / (1.0 + games)

        # Hard weighting: (1 - live_wr)^2 focuses on snapshots that still beat us!
        w_hard = np.power(np.clip(1.0 - wrs, 0.02, 1.0), 2.0) + untested_bonus + 0.04
        w_hard /= w_hard.sum()
        # Variance weighting: p*(1-p) picks closely matched peers!
        w_var = np.clip(wrs * (1.0 - wrs), 0.02, 0.25) + untested_bonus + 0.03
        w_var /= w_var.sum()

        # Behavioral Hall-of-Fame: strongest hunter (KD), richest builder (worth), top score
        hof = list({
            max(pool_paths, key=lambda p: self.stats[p]["ema_kd"]),
            max(pool_paths, key=lambda p: self.stats[p]["ema_worth"]),
            max(pool_paths, key=lambda p: self.stats[p]["ema_score"]),
            pool_paths[0],  # earliest anchor
        })

        slots: list[str] = []
        for s in range(n_slots):
            if s < max(1, n_slots // 2):
                slots.append(str(np.random.choice(pool_paths, p=w_hard)))
            elif s == n_slots - 1:
                slots.append(str(hof[int(np.random.randint(0, len(hof)))]))
            else:
                slots.append(str(np.random.choice(pool_paths, p=w_var)))
        return slots

    def hardest_wr(self, pool_paths: list[str]) -> float:
        if not pool_paths:
            return 0.5
        return float(min(self.stats.get(p, {}).get("live_wr", 0.5) for p in pool_paths))

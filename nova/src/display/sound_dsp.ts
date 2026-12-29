/**
 * Lightweight WebAudio immersion DSP bus for NovaJS SFX.
 *
 * Keeps cockpit warnings crystal-clear on a dedicated uncompressed path while
 * enriching world combat & transitions with four zero-asset, EV-Nova-authentic
 * spatial effects:
 *  1. Heavy explosion / capital-kill low-passed hull-resonance delay tail
 *  2. Orbital-sentry / torpedo EMP stun low-pass muffle sweep
 *  3. Cloak engage/disengage stereo dual-tap phased echo shimmer
 *  4. Subtle metallic docking-bay reverb during Spaceport docking/menus only
 *
 * Every send graph is constructed once per `AudioContext` (WeakMap-cached) and
 * degrades gracefully if a test/browser context omits optional WebAudio nodes.
 */

export type SoundDspRoute = 'cockpit' | 'explosion' | 'cloak' | 'docking' | 'world';

export const HEAVY_EXPLOSION_SOUND_IDS: ReadonlySet<string> = new Set([
    'nova:300', // FAE Large / Nuclear detonation
    'nova:301', // FAE Medium / Large Railgun / Polaron detonation
    'nova:302', // FAE Small / Ship breakup
    'nova:303', // Ship exploding
]);

/** High-energy / heavy ordnance cues that gain a subtle distant-space reflection tail. */
export const HEAVY_WEAPON_SOUND_IDS: ReadonlySet<string> = new Set([
    'nova:202', // Fusion Pulse Cannon
    'nova:210', // Polaron Cannon
    'nova:215', // 200mm Railgun
    'nova:217', // Raven / Hellhound heavy salvo
    'nova:224', // Thunderhead / Graviton Lance
    'nova:227', // EMP Torpedo / Orbital disruptor
    'nova:235', // Winter Tempest
    'nova:236', // Heavy BioRelay / Capacitor beam
]);

export const CLOAK_DSP_SOUND_IDS: ReadonlySet<string> = new Set([
    'nova:380', // Cloak Off
    'nova:381', // Cloak On
]);

export const DOCKING_REVERB_SOUND_IDS: ReadonlySet<string> = new Set([
    'nova:390', // Airlock / docking / departure
    'nova:150', // UI confirm blip
    'nova:151', // UI ping
    'nova:152', // UI tick
    'nova:600', // Retail button click
    'nova:601', // Retail button release
]);

export const EMP_MUFFLE_IDLE_HZ = 20_000;
export const EMP_MUFFLE_LOW_HZ = 1_100;
export const EMP_MUFFLE_RESONANCE_Q = 2.6;
export const EMP_MUFFLE_IDLE_Q = 0.7;

export interface SfxDspBus {
    /** Compressed world combat bus (passes through EMP muffle filter + compressor). */
    readonly input: GainNode;
    /** Uncompressed dry cockpit & warning bus (immune to combat pumping and EMP muffle). */
    readonly cockpitInput: GainNode;
    readonly masterGain: GainNode;
    readonly empFilter?: BiquadFilterNode;
    readonly explosionSend?: GainNode;
    readonly heavyWeaponSend?: GainNode;
    readonly cloakSend?: GainNode;
    readonly dockingSend?: GainNode;
    lastVolume: number;
    lastEmpTriggerAt: number;
}

const sfxBusByContext = new WeakMap<AudioContext, SfxDspBus>();

/**
 * Classify which DSP routing path a sound cue belongs to.
 */
export function classifySoundDspRoute(
    id: string,
    hasPosition: boolean,
    spaceportOpen: boolean,
): SoundDspRoute {
    if (CLOAK_DSP_SOUND_IDS.has(id)) {
        return 'cloak';
    }
    if (id === 'nova:390' || (spaceportOpen && !hasPosition && DOCKING_REVERB_SOUND_IDS.has(id))) {
        return 'docking';
    }
    if (!hasPosition) {
        return 'cockpit';
    }
    if (HEAVY_EXPLOSION_SOUND_IDS.has(id)) {
        return 'explosion';
    }
    return 'world';
}

/**
 * Computes wet send gain for heavy explosions: tight subtle frame-thump up close,
 * slightly more cavernous hull-conducted resonance for mid/far capital booms.
 */
export function explosionDelaySendGain(id: string, attenuation: number): number {
    const safeAtten = Math.max(0, Math.min(1, attenuation));
    if (safeAtten <= 0.01) {
        return 0;
    }
    const sizeScale = id === 'nova:300' || id === 'nova:303'
        ? 1.0
        : id === 'nova:301'
            ? 0.85
            : 0.65;
    // Distance factor peaks around medium-far distance (attenuation ~0.25..0.55)
    const distanceFactor = 0.14 + (1 - safeAtten) * 0.26;
    return Math.min(0.42, distanceFactor * sizeScale);
}

/**
 * Computes wet send gain for heavy ordnance & energy lances: stays tight and
 * crisp at point-blank range while blooming subtly into a distant stereo echo
 * tail for mid-to-far skirmishes.
 */
export function heavyWeaponDelaySendGain(id: string, attenuation: number): number {
    if (!HEAVY_WEAPON_SOUND_IDS.has(id)) {
        return 0;
    }
    const safeAtten = Math.max(0, Math.min(1, attenuation));
    if (safeAtten <= 0.01) {
        return 0;
    }
    const weaponScale = id === 'nova:215' || id === 'nova:227' || id === 'nova:235'
        ? 1.0
        : 0.78;
    const distanceFactor = 0.07 + (1 - safeAtten) * 0.22;
    return Math.min(0.30, distanceFactor * weaponScale);
}

/**
 * Deterministic metallic docking-bay early-reflection impulse (~0.32s stereo).
 * Synthesized once per AudioContext with zero external audio fetches.
 */
export function buildDockingImpulseBuffer(ctx: AudioContext): AudioBuffer | undefined {
    if (typeof ctx.createBuffer !== 'function') {
        return undefined;
    }
    const sampleRate = Number.isFinite(ctx.sampleRate) && ctx.sampleRate > 0 ? ctx.sampleRate : 44_100;
    const durationSec = 0.32;
    const length = Math.max(256, Math.floor(sampleRate * durationSec));
    const buffer = ctx.createBuffer(2, length, sampleRate);
    // Discrete early hangar wall reflections (in seconds) + short metallic tail
    const tapsSec = [0.011, 0.019, 0.031, 0.047, 0.068, 0.095, 0.132];
    let seed = 0x5f3759df;
    const nextRand = (): number => {
        seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
        return (seed / 0xffffffff) * 2 - 1;
    };
    for (let ch = 0; ch < 2; ch++) {
        const data = buffer.getChannelData(ch);
        for (let i = 0; i < length; i++) {
            const t = i / length;
            // Smooth exponential decay with subtle high-end metallic sheen
            const env = Math.pow(1 - t, 3.2) * 0.28;
            data[i] = nextRand() * env;
        }
        for (let k = 0; k < tapsSec.length; k++) {
            // Slight L/R offset for stereo bay width
            const tapTime = tapsSec[k]! + (ch === 1 ? 0.0023 * ((k % 3) + 1) : 0);
            const idx = Math.floor(tapTime * sampleRate);
            if (idx >= 0 && idx < length) {
                const amp = 0.55 * Math.pow(0.72, k) * (k % 2 === 0 ? 1 : -1);
                data[idx] = Math.max(-1, Math.min(1, data[idx]! + amp));
            }
        }
    }
    return buffer;
}

function buildExplosionDelaySend(ctx: AudioContext, masterGain: GainNode): GainNode | undefined {
    if (typeof ctx.createDelay !== 'function' || typeof ctx.createBiquadFilter !== 'function') {
        return undefined;
    }
    try {
        const send = ctx.createGain();
        const lp = ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.setValueAtTime(680, ctx.currentTime);
        lp.Q.setValueAtTime(0.8, ctx.currentTime);

        const delayA = ctx.createDelay(0.5);
        delayA.delayTime.setValueAtTime(0.135, ctx.currentTime);
        const fbA = ctx.createGain();
        fbA.gain.setValueAtTime(0.28, ctx.currentTime);

        const delayB = ctx.createDelay(0.5);
        delayB.delayTime.setValueAtTime(0.225, ctx.currentTime);
        const fbB = ctx.createGain();
        fbB.gain.setValueAtTime(0.20, ctx.currentTime);

        const wet = ctx.createGain();
        wet.gain.setValueAtTime(0.45, ctx.currentTime);

        send.connect(lp);
        lp.connect(delayA);
        delayA.connect(fbA);
        fbA.connect(delayA);
        delayA.connect(wet);

        lp.connect(delayB);
        delayB.connect(fbB);
        fbB.connect(delayB);
        delayB.connect(wet);

        wet.connect(masterGain);
        return send;
    } catch {
        return undefined;
    }
}

function buildHeavyWeaponEchoSend(ctx: AudioContext, masterGain: GainNode): GainNode | undefined {
    if (typeof ctx.createDelay !== 'function' || typeof ctx.createBiquadFilter !== 'function') {
        return undefined;
    }
    try {
        const send = ctx.createGain();
        const bp = ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.frequency.setValueAtTime(950, ctx.currentTime);
        bp.Q.setValueAtTime(0.8, ctx.currentTime);

        const delayL = ctx.createDelay(0.4);
        delayL.delayTime.setValueAtTime(0.068, ctx.currentTime);
        const fbL = ctx.createGain();
        fbL.gain.setValueAtTime(0.18, ctx.currentTime);

        const delayR = ctx.createDelay(0.4);
        delayR.delayTime.setValueAtTime(0.112, ctx.currentTime);
        const fbR = ctx.createGain();
        fbR.gain.setValueAtTime(0.16, ctx.currentTime);

        const wet = ctx.createGain();
        wet.gain.setValueAtTime(0.26, ctx.currentTime);

        send.connect(bp);
        bp.connect(delayL);
        delayL.connect(fbL);
        fbL.connect(delayL);

        bp.connect(delayR);
        delayR.connect(fbR);
        fbR.connect(delayR);

        if (typeof ctx.createStereoPanner === 'function') {
            const panL = ctx.createStereoPanner();
            panL.pan.setValueAtTime(-0.4, ctx.currentTime);
            const panR = ctx.createStereoPanner();
            panR.pan.setValueAtTime(0.4, ctx.currentTime);
            delayL.connect(panL);
            panL.connect(wet);
            delayR.connect(panR);
            panR.connect(wet);
        } else {
            delayL.connect(wet);
            delayR.connect(wet);
        }

        wet.connect(masterGain);
        return send;
    } catch {
        return undefined;
    }
}

function buildCloakEchoSend(ctx: AudioContext, masterGain: GainNode): GainNode | undefined {
    if (typeof ctx.createDelay !== 'function' || typeof ctx.createBiquadFilter !== 'function') {
        return undefined;
    }
    try {
        const send = ctx.createGain();
        const hp = ctx.createBiquadFilter();
        hp.type = 'highpass';
        hp.frequency.setValueAtTime(420, ctx.currentTime);
        hp.Q.setValueAtTime(0.7, ctx.currentTime);

        const delayL = ctx.createDelay(0.4);
        delayL.delayTime.setValueAtTime(0.075, ctx.currentTime);
        const delayR = ctx.createDelay(0.4);
        delayR.delayTime.setValueAtTime(0.135, ctx.currentTime);

        const fbL = ctx.createGain();
        fbL.gain.setValueAtTime(0.24, ctx.currentTime);
        const fbR = ctx.createGain();
        fbR.gain.setValueAtTime(0.24, ctx.currentTime);

        const wet = ctx.createGain();
        wet.gain.setValueAtTime(0.32, ctx.currentTime);

        send.connect(hp);
        hp.connect(delayL);
        hp.connect(delayR);

        // Gentle ping-pong cross-feedback for eerie phase-shift shimmer
        delayL.connect(fbL);
        fbL.connect(delayR);
        delayR.connect(fbR);
        fbR.connect(delayL);

        if (typeof ctx.createStereoPanner === 'function') {
            const panL = ctx.createStereoPanner();
            panL.pan.setValueAtTime(-0.55, ctx.currentTime);
            const panR = ctx.createStereoPanner();
            panR.pan.setValueAtTime(0.55, ctx.currentTime);
            delayL.connect(panL);
            panL.connect(wet);
            delayR.connect(panR);
            panR.connect(wet);
        } else {
            delayL.connect(wet);
            delayR.connect(wet);
        }

        wet.connect(masterGain);
        return send;
    } catch {
        return undefined;
    }
}

function buildDockingReverbSend(ctx: AudioContext, masterGain: GainNode): GainNode | undefined {
    if (typeof ctx.createConvolver !== 'function') {
        return undefined;
    }
    try {
        const impulse = buildDockingImpulseBuffer(ctx);
        if (!impulse) {
            return undefined;
        }
        const send = ctx.createGain();
        const convolver = ctx.createConvolver();
        convolver.buffer = impulse;
        const wet = ctx.createGain();
        wet.gain.setValueAtTime(0.22, ctx.currentTime);

        send.connect(convolver);
        if (typeof ctx.createBiquadFilter === 'function') {
            const damp = ctx.createBiquadFilter();
            damp.type = 'lowpass';
            damp.frequency.setValueAtTime(3_800, ctx.currentTime);
            convolver.connect(damp);
            damp.connect(wet);
        } else {
            convolver.connect(wet);
        }
        wet.connect(masterGain);
        return send;
    } catch {
        return undefined;
    }
}

export function getOrCreateSfxDspBus(ctx: AudioContext, initialMasterVolume: number): SfxDspBus {
    const safeVolume = Math.max(0, Math.min(1, initialMasterVolume));
    let bus = sfxBusByContext.get(ctx);
    if (bus) {
        if (Math.abs(bus.lastVolume - safeVolume) > 1e-4) {
            bus.lastVolume = safeVolume;
            try {
                bus.masterGain.gain.setTargetAtTime(safeVolume, ctx.currentTime, 0.015);
            } catch {
                // Ignore closed context
            }
        }
        return bus;
    }

    const input = ctx.createGain();
    const cockpitInput = ctx.createGain();
    const masterGain = ctx.createGain();
    masterGain.gain.setValueAtTime(safeVolume, ctx.currentTime);

    let worldHead: AudioNode = input;
    let empFilter: BiquadFilterNode | undefined;
    if (typeof ctx.createBiquadFilter === 'function') {
        try {
            empFilter = ctx.createBiquadFilter();
            empFilter.type = 'lowpass';
            empFilter.frequency.setValueAtTime(EMP_MUFFLE_IDLE_HZ, ctx.currentTime);
            empFilter.Q.setValueAtTime(EMP_MUFFLE_IDLE_Q, ctx.currentTime);
            worldHead.connect(empFilter);
            worldHead = empFilter;
        } catch {
            empFilter = undefined;
        }
    }

    if (typeof ctx.createDynamicsCompressor === 'function') {
        const compressor = ctx.createDynamicsCompressor();
        compressor.threshold.setValueAtTime(-14, ctx.currentTime);
        compressor.knee.setValueAtTime(18, ctx.currentTime);
        compressor.ratio.setValueAtTime(4, ctx.currentTime);
        compressor.attack.setValueAtTime(0.004, ctx.currentTime);
        compressor.release.setValueAtTime(0.12, ctx.currentTime);
        worldHead.connect(compressor);
        compressor.connect(masterGain);
    } else {
        worldHead.connect(masterGain);
    }

    // Cockpit warnings bypass world compression and EMP muffle
    cockpitInput.connect(masterGain);
    masterGain.connect(ctx.destination);

    const explosionSend = buildExplosionDelaySend(ctx, masterGain);
    const heavyWeaponSend = buildHeavyWeaponEchoSend(ctx, masterGain);
    const cloakSend = buildCloakEchoSend(ctx, masterGain);
    const dockingSend = buildDockingReverbSend(ctx, masterGain);

    bus = {
        input,
        cockpitInput,
        masterGain,
        empFilter,
        explosionSend,
        heavyWeaponSend,
        cloakSend,
        dockingSend,
        lastVolume: safeVolume,
        lastEmpTriggerAt: -Infinity,
    };
    sfxBusByContext.set(ctx, bus);
    return bus;
}

export function syncSfxDspMasterVolume(
    activeContexts: ReadonlySet<AudioContext>,
    volume: number,
): void {
    const safeVolume = Math.max(0, Math.min(1, volume));
    for (const ctx of activeContexts) {
        const bus = sfxBusByContext.get(ctx);
        if (bus) {
            bus.lastVolume = safeVolume;
            try {
                bus.masterGain.gain.setTargetAtTime(safeVolume, ctx.currentTime, 0.015);
            } catch {
                // Ignore closed context
            }
        }
    }
}

/**
 * Triggers a brief low-pass hull-muffle sweep on the world combat bus when the
 * pilot's ship suffers an EMP weapon stun, leaving cockpit warnings crisp.
 */
export function triggerEmpAudioMuffle(
    ctx: AudioContext,
    durationSec = 0.9,
): boolean {
    const bus = sfxBusByContext.get(ctx);
    const filter = bus?.empFilter;
    if (!bus || !filter || ctx.state !== 'running') {
        return false;
    }
    const now = ctx.currentTime;
    if (now >= bus.lastEmpTriggerAt && now - bus.lastEmpTriggerAt < 0.25) {
        return false;
    }
    bus.lastEmpTriggerAt = now;
    const clampedDur = Math.max(0.35, Math.min(1.4, durationSec));
    const holdUntil = now + Math.min(0.28, clampedDur * 0.35);
    const recoverAt = now + clampedDur;
    try {
        filter.frequency.cancelScheduledValues(now);
        filter.Q.cancelScheduledValues(now);
        filter.frequency.setValueAtTime(Math.max(EMP_MUFFLE_LOW_HZ, filter.frequency.value), now);
        filter.frequency.exponentialRampToValueAtTime(EMP_MUFFLE_LOW_HZ, now + 0.045);
        filter.frequency.setValueAtTime(EMP_MUFFLE_LOW_HZ, holdUntil);
        filter.frequency.exponentialRampToValueAtTime(EMP_MUFFLE_IDLE_HZ, recoverAt);

        filter.Q.setValueAtTime(EMP_MUFFLE_IDLE_Q, now);
        filter.Q.linearRampToValueAtTime(EMP_MUFFLE_RESONANCE_Q, now + 0.05);
        filter.Q.linearRampToValueAtTime(EMP_MUFFLE_IDLE_Q, recoverAt);
        return true;
    } catch {
        return false;
    }
}

/**
 * Connects a voice's output gain node to the appropriate dry bus plus any
 * situational DSP send (explosion delay, cloak shimmer, or docking reverb).
 * Returns any temporary per-voice send GainNode created so caller cleanup can
 * disconnect it cleanly on `onended`.
 */
export function connectVoiceToDspBus(params: {
    ctx: AudioContext;
    bus: SfxDspBus;
    gainNode: GainNode;
    id: string;
    attenuation: number;
    hasPosition: boolean;
    spaceportOpen: boolean;
    loop: boolean;
}): GainNode | undefined {
    const { ctx, bus, gainNode, id, attenuation, hasPosition, spaceportOpen, loop } = params;
    const route = classifySoundDspRoute(id, hasPosition, spaceportOpen);

    if (route === 'cockpit' || route === 'docking' || (route === 'cloak' && !hasPosition)) {
        gainNode.connect(bus.cockpitInput);
    } else {
        gainNode.connect(bus.input);
    }

    if (loop) {
        return undefined;
    }

    if (route === 'explosion' && bus.explosionSend) {
        const wetLevel = explosionDelaySendGain(id, attenuation);
        if (wetLevel > 0.01) {
            const sendGain = ctx.createGain();
            sendGain.gain.setValueAtTime(wetLevel, ctx.currentTime);
            gainNode.connect(sendGain);
            sendGain.connect(bus.explosionSend);
            return sendGain;
        }
    } else if (route === 'cloak' && bus.cloakSend) {
        const sendGain = ctx.createGain();
        sendGain.gain.setValueAtTime(hasPosition ? 0.26 : 0.34, ctx.currentTime);
        gainNode.connect(sendGain);
        sendGain.connect(bus.cloakSend);
        return sendGain;
    } else if (route === 'docking' && bus.dockingSend) {
        const sendGain = ctx.createGain();
        sendGain.gain.setValueAtTime(id === 'nova:390' ? 0.30 : 0.18, ctx.currentTime);
        gainNode.connect(sendGain);
        sendGain.connect(bus.dockingSend);
        return sendGain;
    } else if (route === 'world' && bus.heavyWeaponSend && HEAVY_WEAPON_SOUND_IDS.has(id)) {
        const wetLevel = heavyWeaponDelaySendGain(id, attenuation);
        if (wetLevel > 0.01) {
            const sendGain = ctx.createGain();
            sendGain.gain.setValueAtTime(wetLevel, ctx.currentTime);
            gainNode.connect(sendGain);
            sendGain.connect(bus.heavyWeaponSend);
            return sendGain;
        }
    }

    return undefined;
}

/**
 * Plays a one-shot Spaceport UI sound through the shared WebAudio DSP bus
 * (docking-bay reverb send + master volume) when WebAudio is active.
 * Returns `true` if handled via WebAudio, `false` to fall back to `@pixi/sound`.
 */
export function playSpaceportCueViaDspBus(
    sound: unknown,
    id: string,
    masterVolume: number,
): boolean {
    if (masterVolume <= 0) {
        return true;
    }
    const media = (sound as { media?: { buffer?: AudioBuffer; context?: { audioContext?: AudioContext } } })?.media;
    const ctx = media?.context?.audioContext;
    const buffer = media?.buffer;
    if (
        !ctx
        || !buffer
        || ctx.state !== 'running'
        || typeof ctx.createBufferSource !== 'function'
        || typeof ctx.createGain !== 'function'
    ) {
        return false;
    }
    let source: AudioBufferSourceNode | undefined;
    let gain: GainNode | undefined;
    let sendGain: GainNode | undefined;
    try {
        const bus = getOrCreateSfxDspBus(ctx, masterVolume);
        source = ctx.createBufferSource();
        source.buffer = buffer;
        gain = ctx.createGain();
        gain.gain.setValueAtTime(1, ctx.currentTime);
        source.connect(gain);
        sendGain = connectVoiceToDspBus({
            ctx,
            bus,
            gainNode: gain,
            id,
            attenuation: 1,
            hasPosition: false,
            spaceportOpen: true,
            loop: false,
        });
        source.onended = () => {
            try {
                source?.disconnect();
                gain?.disconnect();
                sendGain?.disconnect();
            } catch {
                // Already disconnected
            }
        };
        source.start(ctx.currentTime);
        return true;
    } catch {
        try {
            source?.disconnect();
            gain?.disconnect();
            sendGain?.disconnect();
        } catch {
            // Ignore cleanup failure
        }
        return false;
    }
}

export interface AmbientSpaceAudioParams {
    /** Normalized ship speed ratio [0, 1]. */
    readonly speedRatio: number;
    /** Normalized solar corona proximity [0, 1] (0 outside solar heat zone). */
    readonly solarProximity: number;
    /** True when the local pilot is flying a Vell-os psychic projection hull. */
    readonly isVellos: boolean;
    /** True when Spaceport UI is open / docked. */
    readonly spaceportOpen: boolean;
    /** True when the local pilot ship is active in space (not dead/absent). */
    readonly playerPresent: boolean;
}

export interface AmbientSpaceAudioHandle {
    update(params: AmbientSpaceAudioParams): void;
    dispose(): void;
}

const ambientByContext = new WeakMap<AudioContext, AmbientSpaceAudioHandle>();

/**
 * Synthesizes a deterministic 2-second seamless stereo brown/pink noise buffer
 * for subtle solar-corona rumble and docked Spaceport air-circulation ambience.
 */
export function buildAmbientNoiseBuffer(ctx: AudioContext): AudioBuffer | undefined {
    if (typeof ctx.createBuffer !== 'function') {
        return undefined;
    }
    try {
        const sampleRate = Number.isFinite(ctx.sampleRate) && ctx.sampleRate > 0 ? ctx.sampleRate : 44_100;
        const durationSec = 2.0;
        const length = Math.max(512, Math.floor(sampleRate * durationSec));
        const buffer = ctx.createBuffer(2, length, sampleRate);
        let seed = 0x243f6a88;
        const nextRand = (): number => {
            seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
            return (seed / 0xffffffff) * 2 - 1;
        };
        const fadeLen = Math.min(2048, Math.floor(length / 8));
        const raw = new Float32Array(length + fadeLen);
        for (let ch = 0; ch < 2; ch++) {
            const data = buffer.getChannelData(ch);
            let acc = 0;
            for (let i = 0; i < length + fadeLen; i++) {
                // Leaky brown-noise integrator for warm, non-harsh low-end texture
                acc = (acc + 0.045 * nextRand()) * 0.96;
                raw[i] = Math.max(-1, Math.min(1, acc * 2.4));
            }
            // Overlap-crossfade extra tail into head so loop boundary is seamless
            for (let i = 0; i < fadeLen; i++) {
                const alpha = i / fadeLen;
                data[i] = raw[i]! * alpha + raw[length + i]! * (1 - alpha);
            }
            for (let i = fadeLen; i < length; i++) {
                data[i] = raw[i]!;
            }
        }
        return buffer;
    } catch {
        return undefined;
    }
}

/**
 * Lazily creates a lightweight procedural WebAudio ambient bed (hull speed hum,
 * solar corona rumble, and docked Spaceport murmur) routed through `bus.masterGain`
 * so master volume & muting apply uniformly. Never starts on a suspended context.
 */
export function getOrCreateAmbientSpaceAudio(
    ctx: AudioContext,
    bus: SfxDspBus,
): AmbientSpaceAudioHandle | undefined {
    const existing = ambientByContext.get(ctx);
    if (existing) {
        return existing;
    }
    if (
        ctx.state !== 'running'
        || typeof ctx.createOscillator !== 'function'
        || typeof ctx.createBufferSource !== 'function'
        || typeof ctx.createBiquadFilter !== 'function'
        || typeof ctx.createGain !== 'function'
    ) {
        return undefined;
    }

    let noiseSource: AudioBufferSourceNode | undefined;
    let coronaFilter: BiquadFilterNode | undefined;
    let coronaGain: GainNode | undefined;
    let hangarFilter: BiquadFilterNode | undefined;
    let hangarGain: GainNode | undefined;
    let oscA: OscillatorNode | undefined;
    let oscB: OscillatorNode | undefined;
    let hullFilter: BiquadFilterNode | undefined;
    let hullGain: GainNode | undefined;

    try {
        const noiseBuffer = buildAmbientNoiseBuffer(ctx);
        if (!noiseBuffer) {
            return undefined;
        }
        const now = ctx.currentTime;

        noiseSource = ctx.createBufferSource();
        noiseSource.buffer = noiseBuffer;
        noiseSource.loop = true;

        coronaFilter = ctx.createBiquadFilter();
        coronaFilter.type = 'lowpass';
        coronaFilter.frequency.setValueAtTime(120, now);
        coronaFilter.Q.setValueAtTime(0.9, now);

        coronaGain = ctx.createGain();
        coronaGain.gain.setValueAtTime(0, now);

        noiseSource.connect(coronaFilter);
        coronaFilter.connect(coronaGain);
        coronaGain.connect(bus.masterGain);

        hangarFilter = ctx.createBiquadFilter();
        hangarFilter.type = 'bandpass';
        hangarFilter.frequency.setValueAtTime(280, now);
        hangarFilter.Q.setValueAtTime(1.4, now);

        hangarGain = ctx.createGain();
        hangarGain.gain.setValueAtTime(0, now);

        noiseSource.connect(hangarFilter);
        hangarFilter.connect(hangarGain);
        hangarGain.connect(bus.masterGain);

        oscA = ctx.createOscillator();
        oscA.type = 'sine';
        oscA.frequency.setValueAtTime(56, now);

        oscB = ctx.createOscillator();
        oscB.type = 'triangle';
        oscB.frequency.setValueAtTime(84, now);

        hullFilter = ctx.createBiquadFilter();
        hullFilter.type = 'lowpass';
        hullFilter.frequency.setValueAtTime(150, now);
        hullFilter.Q.setValueAtTime(0.8, now);

        hullGain = ctx.createGain();
        hullGain.gain.setValueAtTime(0, now);

        oscA.connect(hullFilter);
        oscB.connect(hullFilter);
        hullFilter.connect(hullGain);
        hullGain.connect(bus.masterGain);

        noiseSource.start(now);
        oscA.start(now);
        oscB.start(now);

        let disposed = false;
        const handle: AmbientSpaceAudioHandle = {
            update(params: AmbientSpaceAudioParams) {
                if (disposed || ctx.state !== 'running') {
                    return;
                }
                const t = ctx.currentTime;
                const speed = Math.max(0, Math.min(1, Number.isFinite(params.speedRatio) ? params.speedRatio : 0));
                const solar = Math.max(0, Math.min(1, Number.isFinite(params.solarProximity) ? params.solarProximity : 0));
                const inFlight = params.playerPresent && !params.spaceportOpen;

                const targetCoronaGain = inFlight && solar > 0.01 ? Math.pow(solar, 1.4) * 0.065 : 0;
                const targetCoronaHz = 115 + solar * 305;

                const targetHangarGain = params.spaceportOpen ? 0.018 : 0;

                const baseFreq = params.isVellos ? 148 : 56;
                const pitchLift = params.isVellos ? 1 + speed * 0.28 : 1 + speed * 0.42;
                const targetOscA = baseFreq * pitchLift;
                const targetOscB = targetOscA * 1.5;
                const targetHullHz = params.isVellos ? 320 + speed * 420 : 140 + speed * 140;
                const targetHullGain = inFlight && speed > 0.03
                    ? Math.pow(speed, 1.25) * (params.isVellos ? 0.020 : 0.024)
                    : 0;

                try {
                    coronaGain?.gain.setTargetAtTime(targetCoronaGain, t, 0.14);
                    coronaFilter?.frequency.setTargetAtTime(targetCoronaHz, t, 0.14);
                    hangarGain?.gain.setTargetAtTime(targetHangarGain, t, 0.22);
                    oscA?.frequency.setTargetAtTime(targetOscA, t, 0.12);
                    oscB?.frequency.setTargetAtTime(targetOscB, t, 0.12);
                    hullFilter?.frequency.setTargetAtTime(targetHullHz, t, 0.12);
                    hullGain?.gain.setTargetAtTime(targetHullGain, t, 0.16);
                } catch {
                    // Ignore closed context
                }
            },
            dispose() {
                if (disposed) {
                    return;
                }
                disposed = true;
                ambientByContext.delete(ctx);
                for (const node of [noiseSource, oscA, oscB]) {
                    try {
                        node?.stop();
                    } catch {
                        // Already stopped
                    }
                }
                for (const node of [
                    noiseSource,
                    coronaFilter,
                    coronaGain,
                    hangarFilter,
                    hangarGain,
                    oscA,
                    oscB,
                    hullFilter,
                    hullGain,
                ]) {
                    try {
                        node?.disconnect();
                    } catch {
                        // Already disconnected
                    }
                }
            },
        };
        ambientByContext.set(ctx, handle);
        return handle;
    } catch {
        for (const node of [noiseSource, oscA, oscB]) {
            try {
                node?.stop();
            } catch {
                // Ignore
            }
        }
        for (const node of [
            noiseSource,
            coronaFilter,
            coronaGain,
            hangarFilter,
            hangarGain,
            oscA,
            oscB,
            hullFilter,
            hullGain,
        ]) {
            try {
                node?.disconnect();
            } catch {
                // Ignore
            }
        }
        return undefined;
    }
}

export function disposeAmbientSpaceAudio(ctx: AudioContext): void {
    ambientByContext.get(ctx)?.dispose();
}

import { EcsEvent } from 'nova_ecs/events';
import { EmitFunction } from 'nova_ecs/arg_types';


// Retail snd 150 is the scenario's generic "Beep1" UI feedback sound. No
// target-cycle-specific resource is documented, so the existing UI beep is the
// evidenced fallback instead of an invented sound ID.
export const TARGET_SELECTION_SOUND_ID = 'nova:150';

// Retail snd 371 is named "Klaxxon"; it is the closest warning resource in the
// data because no missile-lock-specific sound field is documented.
export const INCOMING_MISSILE_SOUND_ID = 'nova:371';

/*
 * Retail Nova Sounds.ndat has only five interface tones, snd 150-154
 * ("Beep1"-"Beep5"). Measured: 150 is a short 1.2 kHz double blip, 151 a
 * bright 4 kHz ping, 152 a very short 2 kHz tick, 153 a 2.4 kHz buzz (the
 * refusal tone used throughout), 154 a three-pulse 2.1 kHz alert.
 */

/** Clicking a ship to target it. */
export const CLICK_TARGET_SHIP_SOUND_ID = 'nova:150';
/** Clicking or number-key selecting a stellar. */
export const SELECT_STELLAR_SOUND_ID = 'nova:152';
/** A ship was captured or commandeered; the airlock cycling on board. */
export const CAPTURE_SOUND_ID = 'nova:390';
/** Another ship has just locked onto the player: three-pulse alert. */
export const TARGETED_WARNING_SOUND_ID = 'nova:154';

/** Retail snd 128 "Warp up": the hyperdrive winding up before departure. */
export const HYPERSPACE_WINDUP_SOUND_ID = 'nova:128';
/** Retail snd 130 "Warp out": the arrival flash. */
export const HYPERSPACE_ARRIVAL_SOUND_ID = 'nova:130';

// Retail snd 390 is named "Airlock", which is the evidenced one-shot sound for
// entering or leaving a docked stellar.
export const STELLAR_DOCKING_SOUND_ID = 'nova:390';
export const STELLAR_DEPARTURE_SOUND_ID = STELLAR_DOCKING_SOUND_ID;

/**
 * Sounds tied to the player's own actions rather than to anything in the
 * system. They are preloaded with every system so a time-critical cue such as
 * the hyperdrive wind-up is never still downloading when it should play.
 */
export const COCKPIT_SOUND_IDS: readonly string[] = [
    HYPERSPACE_WINDUP_SOUND_ID,
    HYPERSPACE_ARRIVAL_SOUND_ID,
    TARGET_SELECTION_SOUND_ID,
    SELECT_STELLAR_SOUND_ID,
    'nova:153',
    TARGETED_WARNING_SOUND_ID,
    INCOMING_MISSILE_SOUND_ID,
    STELLAR_DOCKING_SOUND_ID,
];

/**
 * `position` places the sound in the system, so it can be attenuated by how
 * far away it happened. Omit it for sounds that belong to the pilot rather
 * than to a place: UI feedback, cockpit warnings, and their own hyperspace
 * transitions.
 */
export interface SoundEventData {
    id: string;
    loop?: boolean;
    stop?: boolean;
    position?: { x: number, y: number };
    velocity?: { x: number, y: number };
    /** Ship UUID that emitted this weapon sound, used to keep local-ship audio full-scale. */
    source?: string;
}

class SoundEcsEvent extends EcsEvent<SoundEventData> {
    /**
     * Use this for positional sounds: queued events and their subscribers must
     * not retain movement drafts that delta tracking can revoke before playback.
     * EcsEvent has no transform hook, so snapshot before calling the emitter.
     */
    emit(emit: EmitFunction, data: SoundEventData): void {
        const snapshot = { ...data };
        if (data.position !== undefined) {
            snapshot.position = { x: data.position.x, y: data.position.y };
        }
        if (data.velocity !== undefined) {
            snapshot.velocity = { x: data.velocity.x, y: data.velocity.y };
        }
        emit(this, snapshot);
    }
}

export const SoundEvent = new SoundEcsEvent('WeaponFire');

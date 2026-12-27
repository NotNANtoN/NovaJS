import * as t from 'io-ts';
import { Component } from 'nova_ecs/component';
import {
    ReplicationMergeContext,
    replicationPolicies,
} from 'nova_ecs/plugins/multiplayer_plugin';
import { OutfitsStateComponent } from './outfit_plugin';
import { PlayerStateComponent } from './player_state';

export const CLOAK_TRANSITION_MS = 600;
export const CLOAKED_ALPHA = 0.12;

export const CloakDeviceComponent = new Component<{ canCloak: boolean }>('CloakDeviceComponent');

export const CloakStateCodec = t.type({
    cloaked: t.boolean,
    transitionStartedAt: t.number,
    alpha: t.number,
});
export type CloakState = t.TypeOf<typeof CloakStateCodec>;
export const CloakStateComponent = new Component<CloakState>('CloakStateComponent');

function sanitizeCloakState(
    local: CloakState | undefined,
    remote: CloakState,
    context: ReplicationMergeContext,
): CloakState {
    if (!context.localIsAdmin || context.peerIsAdmin) {
        return remote;
    }
    const entity = context.localEntity;
    let cloaked = Boolean(remote.cloaked);
    if (cloaked && entity) {
        const device = entity.components.get(CloakDeviceComponent);
        if (entity.components.has(OutfitsStateComponent) && !device?.canCloak) {
            cloaked = false;
        }
        const playerState = entity.components.get(PlayerStateComponent);
        if (playerState && (playerState.fuel ?? 0) <= 0) {
            cloaked = false;
        }
    }
    const wasCloaked = Boolean(local?.cloaked);
    const transitionStartedAt = Number.isFinite(remote.transitionStartedAt)
        ? remote.transitionStartedAt
        : (local?.transitionStartedAt ?? 0);
    const rawAlpha = Number.isFinite(remote.alpha) ? remote.alpha : (local?.alpha ?? 1);
    const alpha = !cloaked && !wasCloaked
        ? 1
        : Math.max(CLOAKED_ALPHA, Math.min(1, rawAlpha));
    return {
        cloaked,
        transitionStartedAt,
        alpha,
    };
}

replicationPolicies.register(CloakStateComponent, {
    codec: CloakStateCodec,
    authority: 'entity-owner',
    allowOwnerRemoval: false,
    relayOwnerChanges: true,
    merge(local, remote, context) {
        return sanitizeCloakState(local, remote, context);
    },
    sanitizeInbound(remote, context) {
        return sanitizeCloakState(undefined, remote, context);
    },
});

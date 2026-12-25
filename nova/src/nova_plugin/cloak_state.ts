import * as t from 'io-ts';
import { Component } from 'nova_ecs/component';
import { replicationPolicies } from 'nova_ecs/plugins/multiplayer_plugin';

export const CLOAK_TRANSITION_MS = 600;
export const CLOAKED_ALPHA = 0.12;

export const CloakStateCodec = t.type({
    cloaked: t.boolean,
    transitionStartedAt: t.number,
    alpha: t.number,
});
export type CloakState = t.TypeOf<typeof CloakStateCodec>;
export const CloakStateComponent = new Component<CloakState>('CloakStateComponent');

replicationPolicies.register(CloakStateComponent, {
    codec: CloakStateCodec,
    authority: 'entity-owner',
});

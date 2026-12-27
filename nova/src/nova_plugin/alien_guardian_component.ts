import * as t from 'io-ts';
import { Component } from 'nova_ecs/component';
import {
    excludeFromStateHash,
    replicationPolicies,
} from 'nova_ecs/plugins/multiplayer_plugin';

export const AlienGuardianCodec = t.type({
    tier: t.number,
    bountyCredits: t.number,
    callsign: t.string,
});
export type AlienGuardianState = t.TypeOf<typeof AlienGuardianCodec>;
export const AlienGuardianComponent =
    new Component<AlienGuardianState>('AlienGuardianComponent');

replicationPolicies.register(AlienGuardianComponent, {
    codec: AlienGuardianCodec,
    authority: 'server',
});
excludeFromStateHash(AlienGuardianComponent.name);

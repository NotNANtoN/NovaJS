import * as t from 'io-ts';
import { Component } from 'nova_ecs/component';
import { replicationPolicies } from 'nova_ecs/plugins/multiplayer_plugin';

export const FleetMemberDataCodec = t.type({
    fleetId: t.string,
    leaderUuid: t.string,
    role: t.union([t.literal('leader'), t.literal('escort')]),
    slot: t.number,
});
export type FleetMemberData = t.TypeOf<typeof FleetMemberDataCodec>;

/**
 * Every ship in a fleet carries the same stable fleet id. Leaders point to
 * themselves; escorts point at the leader entity UUID. The component is server
 * authoritative because membership and station commands are gameplay state.
 */
export const FleetMemberComponent = new Component<FleetMemberData>(
    'FleetMemberComponent',
);
replicationPolicies.register(FleetMemberComponent, {
    codec: FleetMemberDataCodec,
    authority: 'server',
});

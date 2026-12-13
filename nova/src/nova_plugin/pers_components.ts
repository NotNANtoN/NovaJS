import * as t from "io-ts";
import { PersData, PersDataCodec } from "novadatainterface/PersData";
import { Component } from "nova_ecs/component";
import { replicationPolicies } from "nova_ecs/plugins/multiplayer_plugin";
import { Resource } from "nova_ecs/resource";
import { PersState } from "./pers";

export interface PersInstance {
    data: PersData;
    state: PersState;
}

export const PersComponent =
    new Component<PersInstance>("PersComponent");

export const PersConfiguredComponent = new Component<{
    shipId: string;
}>("PersConfiguredComponent");

export const PersInvincibleComponent =
    new Component<undefined>("PersInvincibleComponent");

export const PersZeroFuelComponent =
    new Component<undefined>("PersZeroFuelComponent");

export const PersWeaponsConfiguredComponent = new Component<{
    shipId: string;
}>("PersWeaponsConfiguredComponent");

export const PersAppearanceComponent = new Component<{
    colour: number;
    shipSubtitle: string;
    hailPict: string | null;
    commQuote: number;
    hailQuote: number;
    linkMission: string | null;
}>("PersAppearanceComponent");

/**
 * Client -> server: the pilot accepted this përs ship's LinkMission. The
 * mission itself lives in the owner-writable PlayerState; the server only
 * applies the përs side effects it owns (Flags 0x0800 leave, 0x0100
 * deactivate), the same one-shot request pattern as surrender/assistance.
 */
export const PersLinkAcceptedRequest = t.intersection([
    t.type({
        target: t.string,
        missionId: t.string,
        sequence: t.number,
    }),
    // The accepted ActiveMission, so a Flags 0x0040 përs can become its
    // special ship instead of a second copy spawning beside it.
    t.partial({ missionUuid: t.string }),
]);
export type PersLinkAcceptedRequest = t.TypeOf<typeof PersLinkAcceptedRequest>;
export const PersLinkAcceptedRequestComponent =
    new Component<PersLinkAcceptedRequest>("PersLinkAcceptedRequestComponent");
export const PersLinkSequenceComponent =
    new Component<number>("PersLinkSequenceComponent");

replicationPolicies.register(PersLinkAcceptedRequestComponent, {
    codec: PersLinkAcceptedRequest,
    authority: "owning-client",
});
replicationPolicies.register(PersLinkSequenceComponent, {
    codec: t.number,
    authority: "local-only",
});

/**
 * Set on a përs ship whose Flags 0x0040 LinkMission was accepted: the ship
 * becomes that mission's single special ship. Server-only.
 */
export const PersBecomesSpecialShipComponent = new Component<{
    missionUuid: string;
    playerUuid: string;
}>("PersBecomesSpecialShipComponent");

export const PersStateResource =
    new Resource<Map<string, PersState>>("PersStateResource");

export const PersStateCodec = t.partial({
    alive: t.boolean,
    grudge: t.boolean,
    likesPlayer: t.boolean,
    quoteShown: t.boolean,
});

export const PersInstanceCodec = t.type({
    data: PersDataCodec,
    state: PersStateCodec,
});

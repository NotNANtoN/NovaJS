import { ShipData } from "novadatainterface/ShipData";
import { makeShip } from "./make_ship";
import {
    ChooseRandomTargetComponent,
    DeathAIComponent,
    FollowComponent,
    NpcAIComponent,
    NpcCombatRoleComponent,
    ShootAllWeaponsComponent,
    WanderComponent,
} from "./npc_components";

export function makeNpc(shipData: ShipData) {
    const ship = makeShip(shipData);
    ship.components.set(ChooseRandomTargetComponent, {
        interval: 1_000,
    });
    ship.components.set(FollowComponent, undefined);
    ship.components.set(ShootAllWeaponsComponent, undefined);
    ship.components.set(WanderComponent, {
        nextTurnAt: 0,
    });
    ship.components.set(NpcAIComponent, undefined);
    ship.components.set(NpcCombatRoleComponent, "personal");
    ship.components.set(DeathAIComponent, undefined);
    return ship;
}

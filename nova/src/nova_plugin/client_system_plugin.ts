import { Plugin } from "nova_ecs/plugin";
import { DeltaPlugin, DeltaResource } from "nova_ecs/plugins/delta_plugin";
import { MovementPlugin } from "nova_ecs/plugins/movement_plugin";
import { TimePlugin } from "nova_ecs/plugins/time_plugin";
import { AnimationPlugin } from "./animation_plugin";
import { AssistancePlugin } from "./assistance_plugin";
import { AsteroidPlugin } from "./asteroid_plugin";
import { BayPlugin } from "./bay_plugin";
import { BeamPlugin } from "./beam_plugin";
import { BlastPlugin } from "./blast_plugin";
import { BoardingPlugin } from "./boarding_plugin";
import { CloakingPlugin } from "./cloaking_plugin";
import { CollisionsPlugin } from "./collisions_plugin";
import { ConquestBotComponent, ConquestBotStateCodec } from "./conquest_config";
import { ConquestWorldStateCodec, ConquestWorldStateComponent } from "./conquest_match";
import { ControlsPlugin } from "./controls_plugin";
import { CreateTimePlugin } from "./create_time";
import { DeathPlugin } from "./death_plugin";
import { DerelictComponent, DerelictData } from "./derelict_component";
import { DisabledPlugin } from "./disabled_plugin";
import { EnergyTransferPlugin } from "./energy_transfer_plugin";
import { EntityBudgetPlugin } from "./entity_budget";
import { EscortPlugin } from "./escort_plugin";
import { FireWeaponPlugin } from "./fire_weapon_plugin";
import { FleetMemberComponent, FleetMemberDataCodec } from "./fleet_component";
import { GameDataResource } from "./game_data_resource";
import {
    GovernmentRelationResource,
    GovernmentRelationStore,
} from "./govt_relations";
import { HealthPlugin } from "./health_plugin";
import { IonizedPlugin } from "./ionization_plugin";
import { JettisonPlugin } from "./jettison_plugin";
import { JumpPlugin } from "./jump_plugin";
import { LegalRecordPlugin } from "./legal_record_plugin";
import { MissionPlugin } from "./mission_plugin";
import { MissionShipsPlugin } from "./mission_ship_plugin";
import { GovtComponent, GovtData } from "./npc_components";
import { createProvocationState, ProvocationResource } from "./npc_hostility";
import { OutfitPlugin } from "./outfit_plugin";
import {
    PersComponent,
    PersInstanceCodec,
    PersLinkAcceptedRequest,
    PersLinkAcceptedRequestComponent,
    PersLinkSequenceComponent,
} from "./pers_components";
import { PlanetPlugin } from "./planet_plugin";
import { PlatformPlugin } from "./platform_plugin";
import { PlayerStatePlugin } from "./player_state";
import { ProjectilePlugin } from "./projectile_plugin";
import { ReturnToQueuePlugin } from "./return_to_queue_plugin";
import { ShipController } from "./ship_controller_plugin";
import { ShipPlugin } from "./ship_plugin";
import { StellarDamagePlugin } from "./stellar_damage_plugin";
import { SurrenderPlugin } from "./surrender_plugin";
import { DominationPlugin } from "./domination_plugin";
import {
    SandboxBountyTargetCodec,
    SandboxBountyTargetComponent,
} from "./sandbox_bounty";
import {
    ContrabandResolutionRequestCodec,
    ContrabandResolutionRequestComponent,
    ContrabandScanCodec,
    ContrabandScanComponent,
} from "./sandbox_economy";
import { TargetPlugin } from "./target_plugin";
import { WeaponPlugin } from "./weapon_plugin";

/**
 * Browser-trimmed counterpart to `SystemPlugin`.
 *
 * Registers every client-side gameplay plugin AND the replicated component
 * codecs and shared resources (`GovernmentRelationResource`,
 * `ProvocationResource`) needed by client gameplay/display systems and to
 * deserialize server-authored entities (`GovtComponent`, `ConquestBotComponent`,
 * `ConquestWorldStateComponent`, `FleetMemberComponent`, `DerelictComponent`,
 * `PersComponent`, `PersLinkAcceptedRequestComponent`,
 * `SandboxBountyTargetComponent`, `ContrabandScanComponent`), while keeping
 * server-only AI, spawning, conquest bot simulation, traffic, patrol, and
 * ambient chatter systems out of `browser_bundle.js`.
 */
export const ClientSystemPlugin: Plugin = {
    name: "ClientSystemPlugin",
    build(world) {
        const gameData = world.resources.get(GameDataResource);
        if (gameData && !world.resources.has(GovernmentRelationResource)) {
            world.resources.set(
                GovernmentRelationResource,
                new GovernmentRelationStore(gameData),
            );
        }
        if (!world.resources.has(ProvocationResource)) {
            world.resources.set(ProvocationResource, createProvocationState());
        }

        world.addPlugin(TimePlugin);
        world.addPlugin(CreateTimePlugin);
        world.addPlugin(EntityBudgetPlugin);
        world.addPlugin(ReturnToQueuePlugin);
        world.addPlugin(PlatformPlugin);
        world.addPlugin(DeltaPlugin);
        world.addPlugin(ShipPlugin);
        world.addPlugin(AnimationPlugin);
        world.addPlugin(ControlsPlugin);
        world.addPlugin(ShipController);
        world.addPlugin(PlanetPlugin);
        world.addPlugin(MovementPlugin);
        world.addPlugin(DeathPlugin);
        world.addPlugin(StellarDamagePlugin);
        world.addPlugin(FireWeaponPlugin);
        world.addPlugin(ProjectilePlugin);
        world.addPlugin(WeaponPlugin);
        world.addPlugin(OutfitPlugin);
        world.addPlugin(PlayerStatePlugin);
        world.addPlugin(CollisionsPlugin);
        world.addPlugin(HealthPlugin);
        world.addPlugin(TargetPlugin);
        world.addPlugin(MissionPlugin);
        world.addPlugin(BeamPlugin);
        world.addPlugin(BayPlugin);
        world.addPlugin(JumpPlugin);
        world.addPlugin(MissionShipsPlugin);
        world.addPlugin(DisabledPlugin);
        world.addPlugin(BoardingPlugin);
        world.addPlugin(EnergyTransferPlugin);
        world.addPlugin(AssistancePlugin);
        world.addPlugin(SurrenderPlugin);
        world.addPlugin(DominationPlugin);
        world.addPlugin(EscortPlugin);
        world.addPlugin(AsteroidPlugin);
        world.addPlugin(LegalRecordPlugin);
        world.addPlugin(IonizedPlugin);
        world.addPlugin(BlastPlugin);
        world.addPlugin(JettisonPlugin);
        world.addPlugin(CloakingPlugin);

        // Register replicated components owned by server-only plugins so the
        // browser serializer/delta decoder handles them cleanly without
        // bundling server AI/spawn modules.
        const deltaMaker = world.resources.get(DeltaResource);
        world.addComponent(GovtComponent);
        world.addComponent(ConquestBotComponent);
        world.addComponent(ConquestWorldStateComponent);
        world.addComponent(FleetMemberComponent);
        world.addComponent(DerelictComponent);
        world.addComponent(PersComponent);
        world.addComponent(PersLinkAcceptedRequestComponent);
        world.addComponent(PersLinkSequenceComponent);
        world.addComponent(SandboxBountyTargetComponent);
        world.addComponent(ContrabandScanComponent);
        world.addComponent(ContrabandResolutionRequestComponent);
        if (deltaMaker) {
            deltaMaker.addComponent(GovtComponent, {
                componentType: GovtData,
            });
            deltaMaker.addComponent(ConquestBotComponent, {
                componentType: ConquestBotStateCodec,
            });
            deltaMaker.addComponent(ConquestWorldStateComponent, {
                componentType: ConquestWorldStateCodec,
            });
            deltaMaker.addComponent(FleetMemberComponent, {
                componentType: FleetMemberDataCodec,
            });
            deltaMaker.addComponent(DerelictComponent, {
                componentType: DerelictData,
            });
            deltaMaker.addComponent(PersComponent, {
                componentType: PersInstanceCodec,
            });
            deltaMaker.addComponent(PersLinkAcceptedRequestComponent, {
                componentType: PersLinkAcceptedRequest,
            });
            deltaMaker.addComponent(SandboxBountyTargetComponent, {
                componentType: SandboxBountyTargetCodec,
            });
            deltaMaker.addComponent(ContrabandScanComponent, {
                componentType: ContrabandScanCodec,
            });
            deltaMaker.addComponent(ContrabandResolutionRequestComponent, {
                componentType: ContrabandResolutionRequestCodec,
            });
        }
    },
};

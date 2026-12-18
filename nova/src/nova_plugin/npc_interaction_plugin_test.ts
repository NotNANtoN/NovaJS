import 'jasmine';
import { Entity } from 'nova_ecs/entity';
import { World } from 'nova_ecs/world';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Angle } from 'nova_ecs/datatypes/angle';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { TimePlugin, TimeResource } from 'nova_ecs/plugins/time_plugin';
import { ChatMessageEvent, ChatMessageEntry, MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { PlayerShipSelector } from './player_ship_plugin';
import { PlayerStateComponent, createInitialPlayerState } from './player_state';
import { GovtComponent } from './npc_plugin';
import { NpcCombatRoleComponent } from './npc_components';
import { NpcTrafficComponent } from './npc_traffic_plugin';
import { MiningShipComponent } from './miner_ai';
import { PlanetComponent } from './planet_plugin';
import { ShieldComponent } from './health_plugin';
import { Stat } from './stat';
import { TargetComponent } from './target_component';
import { ShipDataComponent } from './ship_plugin';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { NpcInteractionPlugin, AmbientChatterStateResource } from './npc_interaction_plugin';

describe('NpcInteractionPlugin', () => {
    let world: World;
    let receivedMessages: ChatMessageEntry[];

    beforeEach(async () => {
        world = new World('npc-interaction-test');
        receivedMessages = [];
        await world.addPlugin(TimePlugin);
        await world.addPlugin(NpcInteractionPlugin);
        world.events.get(ChatMessageEvent)?.subscribe(msg => {
            receivedMessages.push(msg);
        });
    });

    it('scans a player vessel within security range and emits a security notification', () => {
        const player = new Entity('Player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(PlayerStateComponent, createInitialPlayerState())
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });

        const patrol = new Entity('Fed Patrol')
            .addComponent(GovtComponent, { id: 128 })
            .addComponent(NpcCombatRoleComponent, 'military')
            .addComponent(MovementStateComponent, {
                position: new Position(100, 0), // Within 480px scan distance
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });

        world.entities.set('player', player);
        world.entities.set('patrol', patrol);

        world.step();

        expect(receivedMessages.length).toBe(1);
        expect(receivedMessages[0].kind).toBe('security');
        expect(receivedMessages[0].fromName).toBe('Fed Patrol');
        expect(receivedMessages[0].text.length).toBeGreaterThan(10);
    });

    it('does not re-scan within the cooldown window', () => {
        const player = new Entity('Player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(PlayerStateComponent, createInitialPlayerState())
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });

        const patrol = new Entity('Fed Patrol')
            .addComponent(GovtComponent, { id: 128 })
            .addComponent(NpcCombatRoleComponent, 'military')
            .addComponent(MovementStateComponent, {
                position: new Position(100, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });

        world.entities.set('player', player);
        world.entities.set('patrol', patrol);

        world.step();
        expect(receivedMessages.length).toBe(1);

        // Step again immediately: should not emit a second scan
        world.step();
        expect(receivedMessages.length).toBe(1);
    });

    it('emits contextual trader radio chatter referencing real destination planets', () => {
        const planet = new Entity('Earth')
            .addComponent(PlanetComponent, { id: 'nova:128', name: 'Earth' });

        const trader = new Entity('Starling Freighter')
            .addComponent(ShipDataComponent, { ...getDefaultShipData(), name: 'Starling Freighter' })
            .addComponent(NpcTrafficComponent, { phase: 'travelling', destination: 'earth-uuid', readyAt: 0 })
            .addComponent(MovementStateComponent, {
                position: new Position(500, 0),
                velocity: new Vector(100, 0),
                rotation: new Angle(0),
                accelerating: 1,
                turning: 0,
                turnBack: false,
            });

        world.entities.set('earth-uuid', planet);
        world.entities.set('trader-uuid', trader);

        const chatterState = world.resources.get(AmbientChatterStateResource)!;
        chatterState.nextChatterAt = 0; // Trigger immediately

        world.step();

        const chatter = receivedMessages.find(m => m.kind === 'chatter');
        expect(chatter).toBeDefined();
        expect(chatter?.fromName).toBe('Starling Freighter');
        expect(chatter?.text).toContain('Earth');
    });

    it('emits dynamic distress signals naming the attacking vessel when shields drop', () => {
        const attacker = new Entity('Pirate Marauder')
            .addComponent(ShipDataComponent, { ...getDefaultShipData(), name: 'Pirate Marauder' })
            .addComponent(MovementStateComponent, {
                position: new Position(100, 100),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });

        const victim = new Entity('Solar Wind (Freighter)')
            .addComponent(ShipDataComponent, { ...getDefaultShipData(), name: 'Solar Wind (Freighter)' })
            .addComponent(NpcTrafficComponent, { phase: 'travelling', readyAt: 0 })
            .addComponent(TargetComponent, { target: 'attacker-uuid' })
            .addComponent(ShieldComponent, new Stat({ current: 20, max: 100, recharge: 1 })) // 20% shield
            .addComponent(MovementStateComponent, {
                position: new Position(120, 100),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });

        world.entities.set('attacker-uuid', attacker);
        world.entities.set('victim-uuid', victim);

        world.step();

        const distress = receivedMessages.find(m => m.kind === 'chatter'
            && /mayday|under direct attack|hostile engagement/i.test(m.text));
        expect(distress).toBeDefined();
        expect(distress?.fromName).toBe('Solar Wind (Freighter)');
        expect(distress?.text).toContain('Pirate Marauder');
        expect(distress?.text).toContain('20%');
        expect(distress?.system).toBeUndefined(); // Does not pollute the galactic starmap
    });

    it('does not broadcast distress from pirates or marauders', () => {
        const police = new Entity('Fed Gunboat')
            .addComponent(ShipDataComponent, { ...getDefaultShipData(), name: 'Fed Gunboat' })
            .addComponent(MovementStateComponent, {
                position: new Position(100, 100),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });

        const pirate = new Entity('Pirate Marauder')
            .addComponent(ShipDataComponent, { ...getDefaultShipData(), name: 'Pirate Marauder' })
            .addComponent(TargetComponent, { target: 'police-uuid' })
            .addComponent(ShieldComponent, new Stat({ current: 10, max: 100, recharge: 1 }))
            .addComponent(MovementStateComponent, {
                position: new Position(120, 100),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });

        world.entities.set('police-uuid', police);
        world.entities.set('pirate-uuid', pirate);

        world.step();

        const pirateDistress = receivedMessages.find(m => m.fromName === 'Pirate Marauder'
            && /mayday|heavy fire|under direct attack|hostile engagement/i.test(m.text));
        expect(pirateDistress).toBeUndefined();
    });

    it('scans server-side human players (without PlayerShipSelector) and never emits AI chatter or distress from them', () => {
        const attacker = new Entity('Pirate Raider')
            .addComponent(ShipDataComponent, { ...getDefaultShipData(), name: 'Pirate Raider' })
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(MovementStateComponent, {
                position: new Position(50, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });

        // Server-side human player: has PlayerStateComponent + MultiplayerData(owner !== 'server'), NO PlayerShipSelector
        const humanPlayer = new Entity('Human Captain')
            .addComponent(PlayerStateComponent, createInitialPlayerState())
            .addComponent(MultiplayerData, { owner: 'peer-human-1' })
            .addComponent(ShipDataComponent, { ...getDefaultShipData(), name: 'Human Valkyrie' })
            .addComponent(TargetComponent, { target: 'attacker-uuid' })
            .addComponent(ShieldComponent, new Stat({ current: 10, max: 100, recharge: 1 }))
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });

        const patrol = new Entity('Fed Patrol')
            .addComponent(GovtComponent, { id: 128 })
            .addComponent(NpcCombatRoleComponent, 'military')
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(MovementStateComponent, {
                position: new Position(100, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });

        world.entities.set('attacker-uuid', attacker);
        world.entities.set('human-uuid', humanPlayer);
        world.entities.set('patrol-uuid', patrol);

        const chatterState = world.resources.get(AmbientChatterStateResource)!;
        chatterState.nextChatterAt = 0;

        world.step();

        // Security scan MUST fire for server-side human player without PlayerShipSelector,
        // addressed to the player's peer UUID so multiplayer chat routing delivers it.
        const scan = receivedMessages.find(m => m.kind === 'security' && m.to === 'peer-human-1');
        expect(scan).toBeDefined();
        expect(scan?.fromName).toBe('Fed Patrol');

        // Human ship must NEVER emit fake AI ambient chatter or distress calls
        const humanFakeBroadcasts = receivedMessages.filter(m => m.from === 'human-uuid');
        expect(humanFakeBroadcasts).toEqual([]);
    });

    it('delivers server-side security scans via multiplayer outboundChat and broadcasts distress if any human is non-enemy', async () => {
        const { Comms } = await import('nova_ecs/plugins/multiplayer_plugin');
        const { GovernmentRelationResource, GovernmentRelationStore } = await import('./govt_relations');
        const { MockGameData } = await import('novadatainterface/MockGameData');
        const { getDefaultGovtData } = await import('novadatainterface/GovtData');

        const outboundChat: ChatMessageEntry[] = [];
        world.singletonEntity.components.set(Comms, {
            uuid: 'server',
            outboundChat,
        } as never);

        const gameData = new MockGameData();
        gameData.data.Govt.map.set('nova:128', { ...getDefaultGovtData(), id: 'nova:128', name: 'Federation', classes: [1], enemies: [2] });
        gameData.data.Govt.map.set('nova:132', { ...getDefaultGovtData(), id: 'nova:132', name: 'Auroran', classes: [2], enemies: [1] });
        const govtStore = new GovernmentRelationStore(gameData);
        govtStore.getCached(128);
        govtStore.getCached(132);
        await new Promise(resolve => setTimeout(resolve, 0));
        world.resources.set(GovernmentRelationResource, govtStore);

        // First human is Auroran (enemy of Fed), second human is Federation (friendly to Fed)
        const auroranHuman = new Entity('Auroran Pilot')
            .addComponent(PlayerStateComponent, createInitialPlayerState())
            .addComponent(MultiplayerData, { owner: 'peer-auroran' })
            .addComponent(GovtComponent, { id: 132 })
            .addComponent(MovementStateComponent, {
                position: new Position(5000, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });
        const fedHuman = new Entity('Fed Pilot')
            .addComponent(PlayerStateComponent, createInitialPlayerState())
            .addComponent(MultiplayerData, { owner: 'peer-fed' })
            .addComponent(GovtComponent, { id: 128 })
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });
        const patrol = new Entity('Fed Patrol')
            .addComponent(GovtComponent, { id: 128 })
            .addComponent(NpcCombatRoleComponent, 'military')
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(MovementStateComponent, {
                position: new Position(80, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });
        const attacker = new Entity('Pirate Raider')
            .addComponent(ShipDataComponent, { ...getDefaultShipData(), name: 'Pirate Raider' })
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(MovementStateComponent, {
                position: new Position(900, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });
        const fedFreighter = new Entity('Fed Freighter')
            .addComponent(ShipDataComponent, { ...getDefaultShipData(), name: 'Fed Freighter' })
            .addComponent(GovtComponent, { id: 128 })
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(TargetComponent, { target: 'attacker-uuid' })
            .addComponent(ShieldComponent, new Stat({ current: 15, max: 100, recharge: 0 }))
            .addComponent(MovementStateComponent, {
                position: new Position(920, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });

        world.entities.set('human-auroran', auroranHuman);
        world.entities.set('human-fed', fedHuman);
        world.entities.set('patrol-uuid', patrol);
        world.entities.set('attacker-uuid', attacker);
        world.entities.set('freighter-uuid', fedFreighter);

        world.step();

        const queuedScan = outboundChat.find(m => m.kind === 'security' && m.to === 'peer-fed');
        expect(queuedScan).toBeDefined();
        const queuedDistress = outboundChat.find(m => m.fromName === 'Fed Freighter' && m.to === 'all');
        expect(queuedDistress).toBeDefined();
    });
});

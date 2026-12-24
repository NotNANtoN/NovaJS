import { GetWorld } from 'nova_ecs/arg_types';
import { Plugin } from 'nova_ecs/plugin';
import { System } from 'nova_ecs/system';
import { SingletonComponent } from 'nova_ecs/world';
import { ControlStateEvent } from '../nova_plugin/control_state_event';
import { domModalManager } from '../ui/dom_modal_manager';
import { PixiAppResource } from './pixi_app_resource';
import { isSpaceportOpen } from './spaceport_plugin';


const FullscreenSystem = new System({
    name: "FullscreenSystem",
    events: [ControlStateEvent],
    args: [ControlStateEvent, PixiAppResource, GetWorld, SingletonComponent] as const,
    step(event, app, world) {
        if (event.get("fullscreen") === "start") {
            if (isSpaceportOpen(world) || domModalManager.hasOpenModal()) {
                return;
            }
            ((app.canvas ?? (app as any).view) as unknown as HTMLElement).requestFullscreen();
        }
    }
});

export const FullscreenPlugin: Plugin = {
    name: "FullscreenPlugin",
    build(world) {
        world.addSystem(FullscreenSystem);
    },
    remove(world) {
        world.removeSystem(FullscreenSystem);
    }
}

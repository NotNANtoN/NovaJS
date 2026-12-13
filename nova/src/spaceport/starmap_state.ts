import type { ActiveMission, SandboxBountyContract } from '../nova_plugin/player_state';
import type { ConquestSectorOwner } from '../nova_plugin/conquest_config';

export interface StarmapConquestSector {
    systemId: string;
    owner: ConquestSectorOwner;
    captureProgress: number;
    contested?: boolean;
}

export interface StarmapViewState {
    centeredOnce: boolean;
}

export type MissionMarkerType = 'passenger' | 'cargo' | 'storyline';

export interface StarmapPlayerState {
    currentSystem?: string;
    gameDate?: number;
    legalRecords?: Readonly<Record<string, number>>;
    exploredSystems?: readonly string[];
    activeMissions?: readonly ActiveMission[];
    sandboxBounties?: readonly SandboxBountyContract[];
    missionBits?: readonly boolean[];
    gameMode?: 'story' | 'sandbox' | 'conquest';
    conquestSectors?: readonly StarmapConquestSector[];
}

export function consumeInitialCenter(state: StarmapViewState): boolean {
    if (state.centeredOnce) {
        return false;
    }
    state.centeredOnce = true;
    return true;
}

export interface SystemMarkerStyle {
    current: boolean;
    ringColor?: number;
    ringWidth?: number;
}

export function systemMarkerStyle(
    systemId: string,
    currentSystemId: string,
): SystemMarkerStyle {
    return systemId === currentSystemId
        ? { current: true, ringColor: 0xffffff, ringWidth: 2 }
        : { current: false };
}

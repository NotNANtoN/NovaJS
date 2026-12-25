import 'jasmine';
import {
    abbreviateTargetGovernment,
    formatBotTargetSubtitle,
    formatDebugAiModelTag,
    namesItsGovernment,
    targetGovernmentName,
    targetLabel,
} from './target_label';
import { isDebugMode } from './classic_hud_theme';
import { resolveSpaceTargetCallsign } from './target_corners_plugin';

describe('target label', () => {
    it('returns separate retail heading pieces', () => {
        expect(targetLabel('Starbridge', 'Stolen Tech', {
            name: 'Federation',
            commName: 'Federation Navy',
            targetName: 'Fed',
        })).toEqual({
            name: 'Starbridge',
            subtitle: 'Stolen Tech',
            government: 'Fed',
        });
    });

    it('prefers TargetName over the other government names', () => {
        expect(targetGovernmentName({
            name: 'Auroran Empire',
            commName: 'Auroran vessel',
            targetName: 'Auroran',
        })).toBe('Auroran');
    });

    it('falls back for government data without TargetName', () => {
        expect(targetGovernmentName({
            name: 'Federation',
            commName: 'Federation vessel',
        })).toBe('Federation vessel');
        expect(targetGovernmentName({ name: 'Federation' }))
            .toBe('Federation');
    });

    it('leaves ships without a resolved government unchanged', () => {
        expect(targetLabel('Drone', '', undefined)).toEqual({
            name: 'Drone',
            subtitle: undefined,
        });
        expect(targetLabel('Mission Ship', undefined, {
            name: ' ',
            commName: '',
            targetName: '',
        })).toEqual({
            name: 'Mission Ship',
            subtitle: undefined,
        });
    });

    it('uses an authored short name and truncates a long fallback', () => {
        expect(abbreviateTargetGovernment({
            name: 'Association',
            targetName: 'Assoc',
        })).toBe('Assoc');
        expect(abbreviateTargetGovernment({
            name: 'Association',
        })).toBe('Associa…');
    });

    it('formats multiplayer peer targets with CMDR prefix and isPlayer flag', () => {
        expect(targetLabel('Kestrel', 'Zack', { name: 'Auroran', targetName: 'Auroran' }, true)).toEqual({
            name: 'Kestrel',
            subtitle: 'CMDR Zack',
            government: 'Auroran',
            isPlayer: true,
        });
        expect(targetLabel('Viper', '', undefined, true)).toEqual({
            name: 'Viper',
            subtitle: undefined,
            isPlayer: true,
        });
    });
});

describe('a hull that already names its owner', () => {
    it('does not repeat the government', () => {
        // Retail's Federation TargetName is "Fed." and ship 141 is named
        // "Fed Destroyer"; showing both only stutters.
        expect(targetLabel('Fed Destroyer', '', { targetName: 'Fed.' }))
            .toEqual({ name: 'Fed Destroyer', subtitle: undefined });
        expect(targetLabel('Auroran Cruiser', '', { targetName: 'Auroran' }))
            .toEqual({ name: 'Auroran Cruiser', subtitle: undefined });
    });

    it('still labels a generic hull', () => {
        expect(targetLabel('Shuttle', '', { targetName: 'Fed.' }))
            .toEqual({
                name: 'Shuttle',
                subtitle: undefined,
                government: 'Fed.',
            });
        expect(targetLabel('Argosy', '', { targetName: 'Polaris' }))
            .toEqual({
                name: 'Argosy',
                subtitle: undefined,
                government: 'Polaris',
            });
    });

    it('needs every word of the government to be present', () => {
        expect(namesItsGovernment('Moash Warship', 'Family Moash')).toBeFalse();
        expect(namesItsGovernment('Family Moash Warship', 'Family Moash'))
            .toBeTrue();
    });
});

describe('?debug gating for RL model tags and floating space callsigns', () => {
    it('parses ?debug URL query strings safely', () => {
        expect(isDebugMode('')).toBeFalse();
        expect(isDebugMode('?mode=ffa_mega')).toBeFalse();
        expect(isDebugMode('?debug=0')).toBeFalse();
        expect(isDebugMode('?debug=off')).toBeFalse();
        expect(isDebugMode('?debug=false')).toBeFalse();
        expect(isDebugMode('?debug')).toBeTrue();
        expect(isDebugMode('?debug=1')).toBeTrue();
        expect(isDebugMode('?debug=secret-token')).toBeTrue();
    });

    it('hides RL-UNI / RL-v4 / RL-v3 from Target CRT bot subtitles unless ?debug is enabled', () => {
        expect(formatDebugAiModelTag('unified', false)).toBeUndefined();
        expect(formatDebugAiModelTag('v4', false)).toBeUndefined();
        expect(formatDebugAiModelTag('v3', false)).toBeUndefined();
        expect(formatDebugAiModelTag('unified', true)).toBe('RL-UNI');
        expect(formatDebugAiModelTag('v4', true)).toBe('RL-v4');
        expect(formatDebugAiModelTag('v3', true)).toBe('RL-v3');

        const normalSub = formatBotTargetSubtitle({
            callsign: 'Apex',
            tier: 3,
            inFfa: true,
            personality: 'raider',
            aiModel: 'unified',
            debugEnabled: false,
        });
        expect(normalSub).toBe('Apex');
        expect(normalSub).not.toContain('RL-UNI');

        const debugSub = formatBotTargetSubtitle({
            callsign: 'Apex',
            tier: 3,
            inFfa: true,
            personality: 'raider',
            aiModel: 'unified',
            debugEnabled: true,
        });
        expect(debugSub).toContain('RL-UNI');
        expect(debugSub).toContain('T4 RAIDER');
    });

    it('hides floating bot callsigns in space by default while showing subtle silver callsigns for human players', () => {
        const botNormal = resolveSpaceTargetCallsign({
            conquestBot: { callsign: 'RaiderX', tier: 3, personality: 'raider', aiModel: 'unified' },
            isWingmate: false,
            inFfa: true,
            isConquest: false,
            debugEnabled: false,
        });
        expect(botNormal.text).toBeUndefined();

        const botDebug = resolveSpaceTargetCallsign({
            conquestBot: { callsign: 'RaiderX', tier: 3, personality: 'raider', aiModel: 'unified' },
            isWingmate: false,
            inFfa: true,
            isConquest: false,
            debugEnabled: true,
        });
        expect(botDebug.text).toContain('RaiderX');
        expect(botDebug.text).toContain('RL-UNI');

        const human = resolveSpaceTargetCallsign({
            targetPlayer: { pilotName: 'Cmdr Nova' },
            isWingmate: false,
            inFfa: true,
            isConquest: false,
            debugEnabled: false,
        });
        expect(human.text).toBe('Cmdr Nova');
        expect(human.fill).toBe(0xc8ccd2);
    });
});

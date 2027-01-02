import { describe, expect, it } from 'vitest';
import { resolveAgentDefaultConfig, setAgentDefaultOverride } from './agentDefaults';
import { resolveMessageModeMeta } from './messageMeta';

describe('Antigravity defaults', () => {
    const session = { permissionMode: null, modelMode: null, effortLevel: null, metadata: { path: '/', host: 'pc', flavor: 'antigravity' } };

    it('does not send the Claude defaults of the user to an Antigravity chat', () => {
        const agentDefaultOverrides = setAgentDefaultOverride({}, 'claude', 'modelMode', 'opus');
        expect(resolveMessageModeMeta(session, { agentDefaultOverrides })).toEqual({});
    });

    it('uses the same defaults before and after the chat starts', () => {
        const overrides = setAgentDefaultOverride({}, 'gemini', 'modelMode', 'gemini-4-neon-high');
        expect(resolveAgentDefaultConfig(overrides, 'antigravity')).toEqual(resolveAgentDefaultConfig(overrides, 'gemini'));
    });
});

import { describe, expect, it } from 'vitest';
import { defaultWebHarnixSettings, flushAndSwitchHarnessKind, resolveChatSelectionForKind } from './harness-settings';
import type { PickerConnection } from './connection-models';

describe('harness-settings helpers', () => {
  it('preserves per-kind settings and bound models across native -> pi -> acp -> native round-trip', () => {
    const base = defaultWebHarnixSettings();
    const afterNativeToPi = flushAndSwitchHarnessKind(
      base,
      {
        kind: 'native',
        draft: { ...base.native, providerInstanceId: 'conn-1', model: 'gpt-4o-mini', maxTurns: 12 },
      },
      'pi'
    );
    expect(afterNativeToPi.defaultKind).toBe('pi');
    expect(afterNativeToPi.native).toMatchObject({ providerInstanceId: 'conn-1', model: 'gpt-4o-mini', maxTurns: 12 });

    const afterPiToAcp = flushAndSwitchHarnessKind(
      afterNativeToPi,
      {
        kind: 'pi',
        draft: { ...afterNativeToPi.pi, providerInstanceId: 'conn-2', model: 'claude-sonnet-4', reasoning: true },
      },
      'acp'
    );
    expect(afterPiToAcp.defaultKind).toBe('acp');
    expect(afterPiToAcp.pi).toMatchObject({ providerInstanceId: 'conn-2', model: 'claude-sonnet-4', reasoning: true });

    const backToNative = flushAndSwitchHarnessKind(
      afterPiToAcp,
      {
        kind: 'acp',
        draft: { ...afterPiToAcp.acp, defaultAgentId: 'claude', maxConcurrentSessions: 2 },
      },
      'native'
    );
    expect(backToNative.defaultKind).toBe('native');
    expect(backToNative.native).toMatchObject({ providerInstanceId: 'conn-1', model: 'gpt-4o-mini', maxTurns: 12 });
    expect(backToNative.pi).toMatchObject({ providerInstanceId: 'conn-2', model: 'claude-sonnet-4', reasoning: true });
    expect(backToNative.acp).toMatchObject({ defaultAgentId: 'claude', maxConcurrentSessions: 2 });
  });

  it('resolves chat model selection per harness kind and degrades gracefully when bound provider is missing', () => {
    const providers: PickerConnection[] = [
      { id: 'conn-1', name: 'OpenAI', available: true, modelId: 'gpt-4o', models: ['gpt-4o', 'gpt-4o-mini'] },
      { id: 'conn-2', name: 'Anthropic', available: true, modelId: 'claude-sonnet-4', models: ['claude-sonnet-4'] },
    ];
    const base = defaultWebHarnixSettings();
    const settings = {
      ...base,
      native: { ...base.native, providerInstanceId: 'conn-1', model: 'gpt-4o-mini' },
      pi: { ...base.pi, providerInstanceId: 'conn-2', model: 'claude-sonnet-4' },
    };

    expect(resolveChatSelectionForKind('native', settings, providers, 'conn-1')).toBe('conn-1\ngpt-4o-mini');
    expect(resolveChatSelectionForKind('pi', settings, providers, 'conn-1')).toBe('conn-2\nclaude-sonnet-4');
    expect(resolveChatSelectionForKind('acp', settings, providers, 'conn-1')).toBe('');

    const deletedConnSettings = {
      ...settings,
      pi: { ...settings.pi, providerInstanceId: 'conn-deleted', model: 'ghost' },
    };
    expect(resolveChatSelectionForKind('pi', deletedConnSettings, providers, 'conn-1')).toBe('conn-1\ngpt-4o');
  });
});

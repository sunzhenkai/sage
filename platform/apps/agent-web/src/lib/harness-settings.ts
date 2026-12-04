import { defaultSelectionKey, pickerOptions, selectionKey, type PickerConnection } from './connection-models';
import type { AcpHarnessSettings, HarnixSettings, HarnessKind, NativeHarnessSettings, PiHarnessSettings } from './types';

export function defaultWebHarnixSettings(): HarnixSettings {
  return {
    version: 1,
    defaultKind: 'native',
    native: {
      maxTurns: 8,
      maxToolCalls: 32,
      maxToolCallsPerTurn: 4,
      timeoutMs: 180_000,
      includeUsage: true,
      permissionMode: 'readonly',
    },
    pi: {
      reasoning: false,
      contextWindow: 128_000,
      maxTokens: 4_096,
      maxTurns: 8,
      maxToolCalls: 32,
      maxToolCallsPerTurn: 4,
      timeoutMs: 180_000,
      permissionMode: 'readonly',
    },
    acp: {
      defaultAgentId: '',
      maxConcurrentSessions: 4,
      defaults: {
        readonlyOnly: true,
        onUnavailable: 'error',
      },
      agents: {},
    },
  };
}

export type HarnessDraftPatch =
  | { readonly kind: 'native'; readonly draft: NativeHarnessSettings }
  | { readonly kind: 'pi'; readonly draft: PiHarnessSettings }
  | { readonly kind: 'acp'; readonly draft: AcpHarnessSettings };

/**
 * 切换 Harness 实现前把旧实现的草稿 flush 合入对应节点，再更新 defaultKind，
 * 确保往返切换时各实现的参数与各自绑定的 (providerInstanceId, model) 完整保留。
 */
export function flushAndSwitchHarnessKind(
  settings: HarnixSettings,
  patch: HarnessDraftPatch,
  nextKind: HarnessKind
): HarnixSettings {
  return {
    ...settings,
    ...(patch.kind === 'native'
      ? { native: patch.draft }
      : patch.kind === 'pi'
        ? { pi: patch.draft }
        : { acp: patch.draft }),
    defaultKind: nextKind,
  };
}

/**
 * 根据目标 Harness 实现（native / pi）从已绑定配置中还原 Chat ModelPicker 选中的 key；
 * 若绑定的连接或模型已不存在/不可用，优雅回退至默认连接。
 */
export function resolveChatSelectionForKind(
  kind: HarnessKind,
  settings: HarnixSettings | undefined,
  providers: readonly PickerConnection[],
  defaultConnectionId: string | undefined
): string {
  if (kind === 'acp') return '';
  const cfg = settings?.[kind];
  const options = pickerOptions(providers);
  if (cfg?.providerInstanceId) {
    const conn = providers.find((p) => p.id === cfg.providerInstanceId && p.available);
    if (conn !== undefined) {
      const targetModel = cfg.model ?? conn.modelId;
      if (targetModel !== undefined && targetModel !== '') {
        const candidate = selectionKey(conn.id, targetModel);
        if (options.some((o) => o.key === candidate && !o.disabled)) {
          return candidate;
        }
      }
      const fallbackForConn = defaultSelectionKey(providers, conn.id);
      if (fallbackForConn !== '') return fallbackForConn;
    }
  }
  return defaultSelectionKey(providers, defaultConnectionId);
}

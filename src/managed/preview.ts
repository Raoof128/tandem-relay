import { CUE } from '../attention.js';

interface OwnedSession {
  nativeId: string;
  owner: string;
  generation: number;
  provider: 'codex' | 'claude';
}

export interface RuntimeProof extends OwnedSession {
  state: 'working' | 'idle' | 'waiting' | 'unknown';
  approvedIdle: boolean;
  freshUnread: boolean;
  ownedRoot: boolean;
  inputSupported: boolean;
  permissionClear: boolean;
}

/** Pure previews only. Host state can change to idle between checking and submission. */
export function managedPreview(pin: OwnedSession, current: RuntimeProof) {
  if (
    !pin.nativeId ||
    !pin.owner ||
    pin.generation < 1 ||
    pin.provider !== current.provider ||
    pin.owner !== current.owner ||
    pin.nativeId !== current.nativeId ||
    pin.generation !== current.generation ||
    current.ownedRoot !== true ||
    current.approvedIdle !== true ||
    current.freshUnread !== true ||
    current.inputSupported !== true ||
    current.permissionClear !== true ||
    !['working', 'idle'].includes(current.state)
  )
    return null;
  if (pin.provider === 'codex') {
    return {
      method: 'turn/start',
      params: {
        threadId: pin.nativeId,
        input: [],
        toolOutput: { name: 'relay_pending', namespace: null, output: CUE },
      },
    } as const;
  }
  if (pin.provider !== 'claude') return null;
  return {
    type: 'user',
    message: { role: 'user', content: CUE },
    parent_tool_use_id: null,
    isSynthetic: true,
    client_composed: true,
    priority: 'next',
  } as const;
}

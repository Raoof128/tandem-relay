import { isAbsolute, normalize } from 'node:path/posix';
import { CUE } from '../attention.js';

interface QueuePin {
  binary: string;
  binaryIdentity: string;
  socket: string;
  socketIdentity: string;
  threadId: string;
  workspace: string;
  account: string;
  server: string;
}

export interface QueueObservation extends QueuePin {
  privateSocket: boolean;
  pinnedBinary: boolean;
  explicitEndpointOnly: boolean;
  optedIn: boolean;
  loadedRoot: boolean;
  verifiedOwner: boolean;
  state: 'working' | 'idle' | 'waiting' | 'offline' | 'unknown';
}

function localPath(path: string): boolean {
  return (
    isAbsolute(path) &&
    path === normalize(path) &&
    !path.endsWith('/') &&
    !/[?#%\\\p{Cc}\p{Cf}]/u.test(path)
  );
}

/**
 * Pure preview for isolated tests. A real launcher would have to independently
 * establish both pins, including proof the CLI cannot switch to a default daemon.
 */
export function queuePreview(pin: QueuePin, current?: QueueObservation): string[] | null {
  if (
    !current ||
    current.privateSocket !== true ||
    current.pinnedBinary !== true ||
    current.explicitEndpointOnly !== true ||
    current.optedIn !== true ||
    current.loadedRoot !== true ||
    current.verifiedOwner !== true ||
    !['working', 'idle'].includes(current.state)
  )
    return null;
  const keys: (keyof QueuePin)[] = [
    'binary',
    'binaryIdentity',
    'socket',
    'socketIdentity',
    'threadId',
    'workspace',
    'account',
    'server',
  ];
  if (keys.some((key) => !pin[key] || pin[key] !== current[key])) return null;
  if (
    !localPath(pin.socket) ||
    !localPath(pin.binary) ||
    Buffer.byteLength(pin.socket) > 100 ||
    !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(pin.threadId)
  )
    return null;
  return [
    pin.binary,
    '--remote',
    'unix://' + pin.socket,
    'queue',
    '--thread',
    pin.threadId,
    '--message',
    CUE,
  ];
}

/** A positive result is evidence of submission only. Discard all CLI output. */
export function queueOutcome(result?: { code: number | null; warning: boolean }): 'sent' | 'uncertain' {
  return result?.code === 0 && result.warning === false ? 'sent' : 'uncertain';
}

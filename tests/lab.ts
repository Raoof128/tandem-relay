import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Relay } from '../src/broker.js';
import { outputs, type ToolName } from '../src/contract.js';
import { openStore, type Data } from '../src/store.js';
import type { Identity } from '../src/registry.js';

export const key = () => randomUUID();
export class Agent {
  bound = '';
  id = '';
  constructor(
    readonly relay: Relay,
    readonly identity: Identity,
  ) {
    this.rebind();
  }
  rebind() {
    const wasBound = !!this.bound;
    const { code, nonce } = this.relay.join(this.identity);
    this.id = this.relay.approve(code).mailbox_id;
    this.bound = this.relay.collect(nonce);
    if (wasBound) this.presence();
  }
  proof(tool: string) {
    return this.relay.issue(this.bound, 'relay_' + tool);
  }
  call<N extends string>(tool: N, args: Data = {}) {
    const name = ('relay_' + tool) as ToolName & `relay_${N}`;
    const result = this.relay.call(this.proof(tool), name, args);
    return outputs[name].parse(result) as ReturnType<(typeof outputs)[typeof name]['parse']>;
  }
  presence(task = 'Auth', paths: string[] = []) {
    return this.call('presence', { task, area: 'backend', paths });
  }
  inbox(args: Data = {}) {
    return this.call('inbox', args);
  }
  target(peer: Agent, offline = false) {
    const choice = this.call('find', { mailbox_id: peer.id, include_disconnected: offline }).matches[0];
    if (!choice?.target) throw new Error('No target');
    return choice.target;
  }
}

export function lab(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'rr-lab-'));
  const root = join(dir, 'repo');
  const path = join(dir, 'db');
  mkdirSync(root);
  writeFileSync(path, '', { mode: 0o600 });
  const db = openStore(path, true);
  t.after(() => {
    if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let time = Date.now();
  const clock = () => time;
  const tick = (ms: number) => (time += ms);
  const relay = new Relay(db, clock);
  const { tree } = relay.trust(root, true);
  function enroll(provider: Identity['provider']) {
    const agent = new Agent(relay, { tree, provider, native: key(), profile: 'local', role: 'root' });
    agent.presence();
    return agent;
  }
  const [a, b, c, d] = [enroll('codex'), enroll('claude'), enroll('claude'), enroll('codex')];
  const send = (from: Agent, to: Agent, args: Data = {}) =>
    from.call('send', {
      target: from.target(to),
      kind: 'question',
      body: 'Question?',
      key: key(),
      ...args,
    });
  return { a, b, c, d, send, relay, db, tick, clock, path, root, enroll };
}

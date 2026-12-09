/**
 * Coverage gate — runs last (specs run in file order, no shuffling).
 *
 * Every RPC method the app sends to the node (`rpc-inventory.generated.ts`,
 * extracted from the sources) must have been sent by the app's own code at
 * least once during this run, and the node must have answered it without an
 * error at least once.
 */
import { RPC_INVENTORY } from './rpc-inventory.generated';
import { rpcRecords } from './harness';

/**
 * Methods the node legitimately cannot answer successfully in this
 * environment, each with the reason. Empty today — keep it that way if you can.
 */
const REFUSED_BY_DESIGN: Record<string, string> = {};

describe('RPC coverage', () => {
  it('every RPC the app calls was exercised against the node', () => {
    const never = RPC_INVENTORY.filter(method => !rpcRecords.has(method));
    expect(never)
      .withContext('RPC methods in the app that no integration spec sent to the node')
      .toEqual([]);
  });

  it('every RPC the app calls was answered successfully at least once', () => {
    const failing = RPC_INVENTORY.filter(method => {
      const entry = rpcRecords.get(method);
      return entry && entry.ok === 0 && !(method in REFUSED_BY_DESIGN);
    }).map(method => `${method}: ${rpcRecords.get(method)?.errors[0]}`);
    expect(failing).withContext('RPC methods the node only ever rejected').toEqual([]);
  });

  it('no RPC is unknown to the node', () => {
    const unknown = [...rpcRecords.entries()]
      .filter(([, entry]) => entry.errors.some(e => /Method not found|-32601/.test(e)))
      .map(([method]) => method);
    expect(unknown).withContext('RPC methods this node release does not have').toEqual([]);
  });
});

import { isLanded } from './rpc.js';

// The RPC may lose its response after forwarding the transaction.
// The caller has persisted the signature already. Never resubmit here.
export async function submitOnce(rpc, wire) {
  try {
    await rpc.send(wire);
  } catch (err) {
    if (err?.code === -32002 && err.data?.err) return { rejected: err };
    return { uncertain: true };
  }
  return {};
}

export async function launchOutcome(rpc, signature, lastValid) {
  let [status] = await rpc.statuses([signature]);
  if (!status) {
    const height = await rpc.call('getBlockHeight', [{ commitment: 'finalized' }]);
    if (height <= lastValid) return null;
    [status] = await rpc.statuses([signature]);
    if (!status) return { status: 'expired' };
  }
  // A processed signature can still be waiting for confirmation after expiry.
  if (!isLanded(status)) return null;
  return status.err ? { status: 'failed', error: JSON.stringify(status.err) } : { status: 'confirmed' };
}

import { parentPort, workerData } from "node:worker_threads";
import { DefaultWebSocketManagerOptions, SimpleIdentifyThrottler, WebSocketShard, WebSocketShardStatus } from "@discordjs/ws";

// A packaged extension cannot rely on Node stripping TypeScript in node_modules.
// Terminating this worker closes even an in-progress handshake and cancels SDK
// reconnect timers. Shard.destroy() alone does neither in @discordjs/ws 2.0.4.
const { token, intents, gatewayInformation, control } = workerData;
const limits = gatewayInformation.session_start_limit;
const throttle = new SimpleIdentifyThrottler(limits.max_concurrency);
let session = null;
let permit;
function report(message) {
  if (Atomics.load(control, 0)) return;
  if (Atomics.add(control, 1, 1) >= 256) {
    if (!Atomics.exchange(control, 0, 1)) parentPort.postMessage({ failed: true });
    return;
  }
  parentPort.postMessage(message);
}

class AssignmentShard extends WebSocketShard {
  async send(payload) {
    // The SDK submits IDENTIFY and RESUME synchronously inside super.send.
    if (payload.op === 2 || payload.op === 6) {
      if (permit) return report({ failed: true });
      await new Promise(resolve => {
        permit = resolve;
        report({ authorize: true });
      });
    }
    if (!Atomics.load(control, 0)) await super.send(payload);
  }
}

const shard = new AssignmentShard({
  options: { ...DefaultWebSocketManagerOptions, gatewayInformation, shardCount: 1, intents, token },
  retrieveSessionInfo: () => session,
  updateSessionInfo: (_, info) => { session = info; },
  async waitForIdentify(id, signal) {
    if (limits.remaining-- <= 0) {
      report({ failed: true });
      return;
    }
    await throttle.waitForIdentify(id, signal);
  },
}, 0);
shard.on("dispatch", event => report({ event, sessionId: session?.sessionId }));
shard.on("closed", code => report({ code }));
shard.on("error", () => report({ failed: true }));
parentPort.on("message", message => {
  if (message.authorize) {
    permit?.();
    permit = undefined;
  } else if (message.presence && shard.status === WebSocketShardStatus.Ready) {
    // Presence is best-effort; a failed update is not a receiver failure.
    void shard.send({ op: 3, d: message.presence }).catch(() => {});
  }
});
void shard.connect().catch(() => report({ failed: true }));

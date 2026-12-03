import { EventEmitter } from "node:events";

/**
 * In-process pub/sub bus broadcasting real-time transaction status updates to SSE listeners.
 */
export function createPaymentEventBus() {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(200);

  return {
    publishTransactionUpdate(tx) {
      if (!tx?.id) return;
      emitter.emit(`tx:${tx.id}`, tx);
    },

    subscribeTransaction(txId, listener) {
      const channel = `tx:${txId}`;
      emitter.on(channel, listener);
      return () => {
        emitter.off(channel, listener);
      };
    }
  };
}

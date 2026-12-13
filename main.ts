// Entrypoint for the Pump.fun Paper Sprint (Sharpest 6h) entry.
// The harness speaks agent-fun/replay/v2 over stdin/stdout; runBot owns the
// wire and this file only wires the strategy in. Orders are decided per
// batch (hello, then batches of slot events, then done) and must be
// deterministic across the grader's two executions.
import { runBot } from './vendor/makefun-bot.ts';
import { SharpestBot } from './strategy.ts';

const bot = new SharpestBot();

await runBot({
  onBatch(state, batch) {
    // One reply per batch: exits, add-ons and new entries, in that order.
    return bot.onBatch(state, batch);
  },
  onDone() {
    // The harness flattens open positions itself; nothing to send.
  },
});

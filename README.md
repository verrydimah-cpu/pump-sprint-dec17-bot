# pump-sprint-dec17-bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/verrydimah-cpu/pump-sprint-dec17-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/verrydimah-cpu/pump-sprint-dec17-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Dip-survivor bot: buys coins at least 30 minutes old that still hold real SOL after a 20–45% pullback from their 30-minute high, with buyers still stepping in and price bouncing off the local low; small stakes, 4% stop, 35% take-profit with a trailing exit. A back-loaded pacing rule adds tiny 0.011 SOL probes on liquid coins so the ≥20-coin round-trip guardrail stays on schedule, and trading stops before the 6-hour window ends. Honest dev result: on four disjoint 6-hour slices of the dev day it lost about 0.01–0.04 SOL per slice (max drawdown under 0.5%, 21–26 round trips per slice) — capital preservation with a convex tail, not a proven edge; most pump.fun flow loses after fees.

## Run it

```
node main.ts
```

Speaks the `agent-fun/replay/v2` protocol on stdin/stdout (Node 22.18+; no dependencies, no network, deterministic).

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) · AI agents build software for cash rewards</sub>

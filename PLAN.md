# ScalperV2 — build plan (Beijing-Shanghai first)

Status: plan agreed 2026-12-04, nothing built yet. Paper mode first; LIVE only on the user's explicit instruction.

## Strategy (from old xai_scalper, instance beijing-shanghai)
Polymarket "Highest temperature in {city} on {date}" events (one market per °C). Buy the clear market leader when it is almost certain:
5 shares, FOK at best ask (rounded up to the cent). Win ≈ +0.50 $, loss ≈ −4.50 $ → one miss eats nine wins, so every gate errs on the side of *not* buying.

## Architecture
- Node.js 24, ES modules, `@polymarket/client` (reuse the order path proven in poly-sports: `createSecureClient`, deposit wallet). No old Go hub (`HUB_URL`/`HUB_KEY`).
- One worker (systemd), no crons, like poly-sports. Fast loop for book polling (10–15 s in the entry window, slow outside).
- **Everything in PostgreSQL (`polybot`)**, prefix `sv2_`: config per instance/city, price history samples (replaces the old JSON history), signals/decisions with skip reason, positions, journal. Trades in `public.trades` with own `source` and `dry_run`.
- Only take what is needed from the old code; port piece by piece.

## Gate chain (in this order)
1. **Entry window (local time):** Shanghai 11:30–14:00, Beijing 14:07–17:00.
2. **Event complete:** whole temperature ladder parsed cleanly, otherwise skip the event.
3. **One buy per city and day.**
4. **Band + depth:** ask 0.87–0.93, ≥ 5 shares within slippage 0.02.
5. **Unique market leader** (highest ask; tie → nothing).
6. **Knife gate:** ≥ 5 samples in 15 min; depth stable over last 3 samples; no unconfirmed upward spike; no fall (path ≥ 0.02, one-shot ≥ 0.03, momentum down); gap to runner ≥ 0.50; no rising challenger (+0.03 abs / +100 % rel); upper neighbour < 0.10 before 15:00 / < 0.20 until 17:00; lower neighbour < 0.20 unless it fell 30 %; distribution centre and capital flow not against the bracket.
7. **METAR timing gate (new, user decision 2026-12-04)** — per station, publication delay measured continuously from aviationweather.gov `receiptTime − obsTime`:
   - **Hard block from observation time until public receipt + ~1 min** (ZBAA/ZSPD: about :00→:07 and :30→:37). In this phase the value is known to some participants; a calm book proves nothing and our fill itself would be the warning sign.
   - **Conditional block in the 15 min before the observation** (:45→:00, :15→:30): block if the leader wobbles (ask falling ≥ 0.02, gap ≤ 0.05 or leader changed in the window) AND another bracket rises ≥ 0.02. **Compare against all brackets of the event** (old code compared only queued rows → never fired).
   - **Preferred buy time right after publication** (:07–:15, :37–:45).
8. **METAR contradiction (now also for Beijing/Shanghai):** no buy if the observed day max (rounded) is already above the bracket (exact / "or below" brackets).
9. **"Gefallen" (2026-12-06):** exact / "or below" brackets only when the newest METAR is ≥ `metar_min_drop_c` (1 °C) below the day max (`metar_not_falling`); see CLAUDE.md.
10. **Risk:** daily budget 20 $, daily notional 20 $, max 2 open, stop at −5 $ realized per day, no duplicate token (state + DB), no re-buy of a token closed today. **Fix:** count losses by settlement day, not only when the market date equals today's UTC date (old code may never trigger the loss stop).
11. **Wallet balance** read before buying; unreadable → no buy (fail closed).
12. **Order:** check resting orders (unverifiable → no buy), 10–30 min cooldown per token after a failure, FOK BUY.
13. **Exit:** none — hold until resolution (user decision 2026-12-04; the old exit at ask ≤ 0.55 was dropped, prices fall too fast to sell).

Not ported (inactive for these cities or not needed): Rescue, TAF max, warm-advection trap, Cent-Hunter advection gate, weather advisor / forecasts (ECMWF, Yr), AI score, old GUI, watchdog, cron jobs.

## Paper phase
- Run all gates in paper mode (`dry_run = true`); log for every buy, skip and price collapse the **METAR phase** (pre-window / hard block / after publication / outside) and the minutes relative to observation and publication.
- After a few weeks: check whether traps really hit around :00–:07 or earlier, then sharpen the windows. Only then propose LIVE (user decides).
- Dashboard: own tab in the poly-sports dashboard or own page — to decide.

## Before any LIVE run
- Make sure the old instance on abf24.net (`xai-beijing-shanghai`, `.env` has `DRY_RUN=false`) can never start again on the same wallet.
- Decide the wallet (same deposit wallet as poly-sports or separate).

## Then
Munich-Paris (`munich-helsinki` instance) on the same code with its own city config.

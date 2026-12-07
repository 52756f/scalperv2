# ScalperV2

Weather scalper V2 for Polymarket "Highest temperature in {city} on {date}" markets — successor of the old Perl xai_scalper.

- **Path:** /root/scalperv2 · **Plan / gate chain in detail:** `PLAN.md`
- **Status (2026-12-06):** instance `beijing-shanghai` (label BeijShang) running in **paper mode** with **6 cities**: Beijing, Shanghai + Munich, Paris, Milan, Buenos Aires (added 2026-12-06, user). LIVE only on the user's instruction.

## ⚠️ Rules
- **Real money.** Paper mode first. LIVE only on explicit instruction by the user. In paper mode experiment freely.
- **No order code and no keys in this project yet** → it cannot trade. The worker refuses to start if `sv2_instances.dry_run = false`.
- **Wallet when LIVE (user decision 2026-12-04): the same wallet as poly-sports** (deposit wallet 0x764b…2A0A, order path from `poly-sports/lib/trading.mjs`). Before LIVE: make sure the old instance on abf24.net (`xai-beijing-shanghai`, its `.env` has `DRY_RUN=false`) can never start again — same wallet.
- **Transfer from the old code: take only what is needed, never bulk-copy** (user stopped a bulk copy). Old code: `ssh -4 doxi99@abf24.net`, `~/polymarket/xai_scalper` (Perl, `lib/XaiScalper/*.pm`); read there over SSH, port piece by piece. Never copy `.env` files. (SSH works since 2026-12-04: nft geoblock exception for 193.201.15.123.)
- **Everything in PostgreSQL** (`polybot`, same `DATABASE_URL` as poly-sports, `.env` here contains only that line). Tables prefix `sv2_`. No JSON state files.
- Machine rules: /root/.claude/CLAUDE.md (no /tmp; logs /mnt/abf24/logs/vps-debian13/scalperv2-worker.log).

## Strategy
Buy the unique market leader bracket when almost certain: ask 0.87–0.93, 5 shares, FOK at best ask rounded up to the cent. Win ≈ +0.50 $, loss ≈ −4.50 $ → one miss eats nine wins; every gate errs on the side of not buying.
**No exit — hold until resolution (user decision 2026-12-04):** when a leader collapses the price falls too fast to sell (replay: exits at ask ≤ 0.55 filled at bids 0.01–0.37 and made every variant worse; a METAR-based exit would come even later). Protection happens only at entry (gates).
Entry windows (local time of each city, `sv2_cities.entry_start_min/entry_end_min`, timezone per city):
| City | Station | Window (local) | ≈ UTC in Dec |
|---|---|---|---|
| Shanghai | ZSPD | 11:30–14:00 | 03:30–06:00 |
| Beijing | ZBAA | 14:07–17:00 | 06:07–09:00 |
| Milan | LIMC (Malpensa) | 13:30–16:30 | 12:30–15:30 |
| Munich | EDDM | 14:00–17:00 | 13:00–16:00 |
| Paris | LFPB (Le Bourget, not CDG) | 14:00–17:00 | 13:00–16:00 |
| Buenos Aires | SAEZ (Ezeiza) | 15:00–18:00 | 18:00–21:00 |

**Windows follow the season (user 2026-12-06: "Ortszeit und optimales Kauffenster der Jahreszeit entsprechend").** Set from `research/max-timing.mjs` on IEM METAR 2018–2025 for Dec/Jan (SAEZ 2022–23 missing): window starts when the day max still rises ≥ 2 °C on ≤ ~10 % of days and ends when it is reached on ~98–100 % (Beijing/Shanghai windows fit the same rule). **Re-check in February/March** (`node research/max-timing.mjs EDDM:Europe/Berlin,… 3,4`) — the peak moves later in spring/summer in Europe and earlier in autumn in Buenos Aires; the old bot used seasonal peak hour ± 2 h (`xai_scalper_config_current` schedule.seasonal_peak_hours).
**Caution Munich/Paris in winter:** the day max is only reached by 18:00 on ~89–92 % of days (night-time warm advection; Milan, Buenos Aires, Beijing, Shanghai ~99–100 %). The old bot's warm-advection trap is not ported — watch losses there. Nowcast shadow exists only for ZBAA/ZSPD (null for the new stations).
Risk caps raised for 6 cities (paper, 2026-12-06): `max_open_total` 6, `daily_notional_cap` 30, `balance_cap_usd` 30; daily loss stop −5 counts for all cities together.
Thresholds: `sv2_instances.params` (1:1 from the old instance .env); cities: `sv2_cities`.

## METAR timing gate (user decision 2026-12-04)
Why: some market participants know the next observation before it is published; the leader shift often shows before/around publication; publication delay differs per station.
- **hard** (obs time → public receipt + 60 s): never buy. **pre** (15 min before next obs): block only if leader wobbles (ask falling / gap ≤ 0.05 / leader changed) AND another bracket rises ≥ 0.02 — compared against **all** brackets (old code compared only queued rows → never fired). **post** (8 min after publication): preferred. **free**: otherwise.
- Delay measured continuously from aviationweather.gov `receiptTime − obsTime` (`sv2_metar`). ZBAA/ZSPD: obs :00/:30 UTC, public ≈ 5.3 min later.
- Also: no buy if the observed day max (METAR) is already above the bracket (exact / "or below"); no buy without a METAR younger than 2 h.
- **"Gefallen" gate (user 2026-12-06, after Munich −3°C lost: flat overcast day at −3 for 7 h, one −2 at 17:50 after the 16:27 buy):** exact / "or below" brackets only when the newest METAR is ≥ `metar_min_drop_c` (params, 1 °C; 0 = off; migration 007) below the day max, else `metar_not_falling`. `research/flat-day.mjs` (METAR 2018–2026, Nov–Feb, buy at window end, price 0.93 assumed): Munich 93.7 → 97.3 % hits (80 % of days kept), Paris 92.5 → 98.0 %, Milan 98.2 → 99.4 %, Shanghai 94.0 → 99.6 %, Beijing 99.5 → 99.9 %; mid-window it keeps only ~25–40 % of days. A pure "flat 4 h" filter helped little. The market already filters by price, so the real gain is smaller than these numbers.
  **Switched OFF on 2026-12-07 (user, migration 008: `beijing-shanghai` → 0; `test-bs` keeps 1 for sim scenario 13):** once the newest METAR is ≥ 1 °C below the day max, the market already prices the leader above the 0.87–0.93 band, so gate + band let almost nothing through — of all in-band moments 2026-12-05..07 only Shanghai 12-05 had a fallen temperature, and the gate would have blocked 3 of the 4 paper buys (Beijing 5°C win, Paris 5°C win, Munich −3°C loss). Code stays; a variant would need a higher band after a drop (backtest first).
- **Inversion gate (user 2026-12-07: "sieh dir die Wetterlage/Prognose von Munich 6.12. an und mach daraus ein Gate"; migration 009, `lib/forecast.mjs`):** 6.12. was a high-pressure fog/inversion day (Q1037, OVC004, −4..−3 all day; forecast for the evening flat at −2.7..−2.9 while normal days cool 2–4 °C after the peak). Per city switch **`sv2_cities.inversion_gate` (only Munich)**: exact / "or below" bracket → skip `inversion_flat` when `head = max(forecast hours after now..23) − forecast now + (newest METAR − day max) ≥ 0` AND day range since 06:00 (METAR) ≤ `inversion_max_range_c` (1). Forecast: Open-Meteo hourly (free, no key), fetched hourly while the city is active → `sv2_forecast`; older than `forecast_max_age_min` (180) or missing → `forecast_unavailable` (no buy). Research: `research/forecast-gate.mjs` (Munich winters 2022–26: blocks ~11 of 444 days, those won only ~70 %; break-even ≈ 92 %), `research/forecast-band.mjs` (old ladders Nov 2026, Munich 14–17 h: 9 in-band days, all won, gate blocks 1; would have blocked 6.12.). Forecast alone (without the range condition) is useless as a gate: the market already prices it — almost all in-band moments have a flat forecast (same trap as "Gefallen"). Small n → watch `inversion_flat` skips vs. outcomes. Sim scenarios 9–12.
- **Fetch freshness (user decision 2026-12-05):** no buy unless the last *successful* METAR fetch is ≤ 3 min old (`metar_fetch_stale`), so an outage of aviationweather.gov (9 timeouts/fetch errors on 2026-12-05) never lets the bot buy without knowing the newest report; a failed fetch is retried after 15 s while a city is active (else next regular interval). Before, after 30 min without the newest report the hard block ended and a report up to 2 h old was accepted.
- Finding: with the strict knife gate (gap ≥ 0.50, drop ≤ 0.02) the conditional pre-block rarely adds anything — the knife already blocks most of those patterns.

## Fixes vs. the old bot
- Publication guard now sees all brackets (was dead).
- Daily loss stop counts P&L by settlement day (exit/resolution, UTC); the old one only counted when market date = today UTC → probably never fired.
- Risk caps (max open, daily notional, budget) also apply in paper mode, so paper = live behaviour.

## Code
- `worker.mjs <instance>` — loop: METAR every 60 s while active; during warm-up (20 min before window) → window end + 2 h poll all brackets every 15 s (`POST clob /books`), store samples, gates in the window, paper buy, no exit (hold), resolve via CLOB `/markets/{cid}` every 5 min, status → `sv2_status`. `--once` = one cycle. `SV2_CLOCK_SHIFT_MIN` = test only (shifts local clock).
- `lib/knife.mjs` — 1:1 port of old KnifeGate + fixed pre-publication race. `lib/metar.mjs` — METAR store, delay stats, phase. `lib/history.mjs` — price rings in memory + `sv2_samples`/`sv2_event_flow` (reloaded on start, pruned after 3 days). `lib/polymarket.mjs` — public reads only.
- Tables: `sv2_instances`, `sv2_cities`, `sv2_samples`, `sv2_event_flow`, `sv2_metar`, `sv2_decisions` (runs of identical decisions merged), `sv2_positions` (UNIQUE instance+city+day; `last_bid`/`last_ask`/`last_price_at` refreshed every cycle for open positions → dashboard "Aktuell" / "Wert jetzt", migration 006), `winner_label` = winning bracket, set on resolution — own label on a win, from the Gamma event on a loss, retried for 7 days if the event is not resolved yet (`fetchWinnerLabel`, 2026-12-06), `sv2_collapses` (leader ≥ 0.80 falling ≥ 0.15 in 15 min, with METAR phase), `sv2_status`. Migrations: `node db/migrate.mjs`.
- Tests: `node test/sim.mjs test-bs` (logs to `scalperv2-sim.log`, not the worker log; `SV2_LOG_FILE` in `lib/log.mjs`) — 13 scenarios (METAR fetch stale, buy post, no exit/hold, city/day, hard block, pre calm buy, contradiction, not falling, next bracket, falling knife, band, race, loss stop) on instance `test-bs` (disabled copy, cleans up). Run after every gate change.
- Service: `scalperv2-worker.service` (paper; `systemctl restart scalperv2-worker` after code changes). Packages via symlink `node_modules → /root/polymarket/node_modules`.
- Dashboard: tab **Wetter-Scalper** in the poly-sports dashboard (`GET /api/scalper`, read-only).

## Agents (global, ~/.claude/agents/)
- `log-watch` (read-only) also covers ScalperV2: `scalperv2-worker.log`, the service, `sv2_status` freshness. Use it for log reviews.
- `gemini-research` for general web research only (never Polymarket, never decisions).

## Not ported (inactive for these cities / not needed)
Rescue, TAF max, warm-advection trap, Cent-Hunter advection gate, weather advisor / ECMWF / Yr forecasts, AI score, old GUI, watchdog, crons, paper rotation gate.

## Track record of the old bot (trades table)
BeijShang: 3 live, all won, +1.66 $. MunPar: 10 live, 9 won, 1 lost (−4.53 $), net ≈ +1 $.

## Git
- Private repo `git@github.com:52756f/scalperv2.git` (branch main, since 2026-12-04). `.gitignore` excludes `.env*`, the `node_modules` symlink, logs. The DB is not in git — it is backed up on the remote DB server (abf24.net), no local backup needed (user, 2026-12-04).

## Research: other weather strategies (2026-12-04)
Backtest on recorded ladders (`xai_scalper_market_snapshots`, 10.–28.11.2026, 27 cities, 536 resolved city-days; winners in `sv2_research_outcomes`). Scripts: `research/fetch-outcomes.mjs`, `research/backtest.mjs`, `research/backtest2.mjs`. Fees ignored (would make results worse).
- **Cheap / edge brackets lose heavily (longshot bias):** bought at ask, 1–20 ¢ brackets return −40 … −80 % in every phase (D-1 and D). "or below/or higher" brackets at 1–2 ¢: 0 of ~500 won. → No tail-buying strategy.
- **Selling cheap brackets (buying NO at the bid) is ~break-even:** the spread eats the bias (best: D-1, bid 5–10 ¢, +1.2 % on stake, not significant).
- **Buy on D-1 + take-profit sell is worse than holding** in every price band (TP sells winners early, losers stay). Only D-1 35–70 ¢ held to resolution was about fair to slightly positive (+1 … +7 %, small n, not significant).
- **Scalper band 0.87–0.93 without gates:** 87.9 % won at Ø ask 0.901 → −2.2 ¢/share. Break-even needs ≥ 90.1 % → the gates must add > 2 pp hit rate. Next check: replay the V2 gate chain on these snapshots.
- Web research (gemini-research): only one quantitative study (Qiu & Qiu, arXiv 2610.13593, Polymarket weather): longshots overpriced at 30–48 h, favourites overpriced in the last 1–12 h — consistent with our data. Most trader claims online are unverified anecdotes. Polymarket weather taker fee reportedly C·0.01·p·(1−p) (unverified).

## Gate replay (2026-12-04, `research/replay-gates.mjs`)
All 27 cities, Nov 10–28, recorded ladders (~1/min), first buy per city-day, publication assumed obs + 5.5 min; windows: B/S real, others peak ±2 h.
- Band + leader only: 367 buys, 83.9 % won (needs 89.2 %) → −5.3 ¢/share. **Knife gate does the work:** 120 buys, 92.5 % won (needs 91.0 %) → +1.5 ¢/share.
- METAR freshness/contradiction added nothing; hard block + pre-race removed 13 buys incl. winners → 91.6 %, +0.5 ¢. Exit at ask ≤ 0.55 made every variant worse (sells at bid 0.01–0.37 in a thin book).
- Full chain by phase: pre 95.6 % (45), post 85.4 % (48), free 100 % (14). All 9 losses: Busan 3, Madrid 2, Ankara, Chengdu, Singapore, Tokyo. Beijing 2/2, Shanghai 7/7.
- Exit discarded (user 2026-12-04, see Strategy). Open question: post-phase weakness (small n, one month only).

## Nowcast table (2026-12-04 — live in the worker as SHADOW only: `nowcast_p` in sv2_decisions/sv2_positions, shown in the dashboard, never gates; tables for months 11, 12, 1; `lib/nowcast.mjs`, `research/build-nowcast.mjs`, table `sv2_nowcast`)
P(day max still rises by 0/1/2/≥3 °C | station, month ±1, local half-hour, gap = max so far − now, 1 h trend), from IEM METAR 2018–2025 (`sv2_research_metar`, `research/fetch-metar-years.mjs`). Built for ZBAA/ZSPD, month 11.
- Well calibrated late in the day (forecast 99 % → 99–100 % real); mid-day bins off by 10–20 pp. Brier: Beijing 0.084, Shanghai 0.057.
- Example, at the max with flat trend, P(stays): Beijing 12:00 25 %, 14:00 65 %, 15:00 94 %; Shanghai 12:00 55 %, 13:00 77 %, 14:00 93 %.
- **Alone it is not a usable gate in the entry windows:** Shanghai 54 market moments with leader 0.87–0.93 had model < 90 %, yet the leader won 100 % — the market knows the forecast for the rest of the day; the climatological table does not. Next: add the hourly forecast for the remaining hours (Open-Meteo) as a feature.

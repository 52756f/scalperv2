# ScalperV2

Weather scalper V2 for Polymarket "Highest temperature in {city} on {date}" markets — successor of the old Perl xai_scalper.

- **Path:** /root/scalperv2 · **Plan / gate chain in detail:** `PLAN.md`
- **Status (2026-12-04):** instance `beijing-shanghai` (label BeijShang) built and running in **paper mode**. Next: collect paper results; later Munich-Paris; LIVE only on the user's instruction.

## ⚠️ Rules
- **Real money.** Paper mode first. LIVE only on explicit instruction by the user. In paper mode experiment freely.
- **No order code and no keys in this project yet** → it cannot trade. The worker refuses to start if `sv2_instances.dry_run = false`.
- **Wallet when LIVE (user decision 2026-12-04): the same wallet as poly-sports** (deposit wallet 0x764b…2A0A, order path from `poly-sports/lib/trading.mjs`). Before LIVE: make sure the old instance on abf24.net (`xai-beijing-shanghai`, its `.env` has `DRY_RUN=false`) can never start again — same wallet.
- **Transfer from the old code: take only what is needed, never bulk-copy** (user stopped a bulk copy). Old code: `ssh -4 doxi99@abf24.net`, `~/polymarket/xai_scalper` (Perl, `lib/XaiScalper/*.pm`); read there over SSH, port piece by piece. Never copy `.env` files. (SSH works since 2026-12-04: nft geoblock exception for 193.201.15.123.)
- **Everything in PostgreSQL** (`polybot`, same `DATABASE_URL` as poly-sports, `.env` here contains only that line). Tables prefix `sv2_`. No JSON state files.
- Machine rules: /root/.claude/CLAUDE.md (no /tmp; logs /mnt/abf24/logs/vps-debian13/scalperv2-worker.log).

## Strategy
Buy the unique market leader bracket when almost certain: ask 0.87–0.93, 5 shares, FOK at best ask rounded up to the cent. Win ≈ +0.50 $, loss ≈ −4.50 $ → one miss eats nine wins; every gate errs on the side of not buying.
Entry windows (local, Asia/Shanghai): Shanghai 11:30–14:00, Beijing 14:07–17:00 (= 04:30–07:00 and 07:07–10:00 CET).
Thresholds: `sv2_instances.params` (1:1 from the old instance .env); cities: `sv2_cities`.

## METAR timing gate (user decision 2026-12-04)
Why: some market participants know the next observation before it is published; the leader shift often shows before/around publication; publication delay differs per station.
- **hard** (obs time → public receipt + 60 s): never buy. **pre** (15 min before next obs): block only if leader wobbles (ask falling / gap ≤ 0.05 / leader changed) AND another bracket rises ≥ 0.02 — compared against **all** brackets (old code compared only queued rows → never fired). **post** (8 min after publication): preferred. **free**: otherwise.
- Delay measured continuously from aviationweather.gov `receiptTime − obsTime` (`sv2_metar`). ZBAA/ZSPD: obs :00/:30 UTC, public ≈ 5.3 min later.
- Also: no buy if the observed day max (METAR) is already above the bracket (exact / "or below"); no buy without a METAR younger than 2 h.
- Finding: with the strict knife gate (gap ≥ 0.50, drop ≤ 0.02) the conditional pre-block rarely adds anything — the knife already blocks most of those patterns.

## Fixes vs. the old bot
- Publication guard now sees all brackets (was dead).
- Daily loss stop counts P&L by settlement day (exit/resolution, UTC); the old one only counted when market date = today UTC → probably never fired.
- Risk caps (max open, daily notional, budget) also apply in paper mode, so paper = live behaviour.

## Code
- `worker.mjs <instance>` — loop: METAR every 60 s while active; during warm-up (20 min before window) → window end + 2 h poll all brackets every 15 s (`POST clob /books`), store samples, gates in the window, paper buy, paper exit (ask ≤ 0.55 → sell at bid), resolve via CLOB `/markets/{cid}` every 5 min, status → `sv2_status`. `--once` = one cycle. `SV2_CLOCK_SHIFT_MIN` = test only (shifts local clock).
- `lib/knife.mjs` — 1:1 port of old KnifeGate + fixed pre-publication race. `lib/metar.mjs` — METAR store, delay stats, phase. `lib/history.mjs` — price rings in memory + `sv2_samples`/`sv2_event_flow` (reloaded on start, pruned after 3 days). `lib/polymarket.mjs` — public reads only.
- Tables: `sv2_instances`, `sv2_cities`, `sv2_samples`, `sv2_event_flow`, `sv2_metar`, `sv2_decisions` (runs of identical decisions merged), `sv2_positions` (UNIQUE instance+city+day), `sv2_collapses` (leader ≥ 0.80 falling ≥ 0.15 in 15 min, with METAR phase), `sv2_status`. Migrations: `node db/migrate.mjs`.
- Tests: `node test/sim.mjs test-bs` — 11 scenarios (buy post, exit, city/day, hard block, pre calm buy, contradiction, next bracket, falling knife, band, race, loss stop) on instance `test-bs` (disabled copy, cleans up). Run after every gate change.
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

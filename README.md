# Serverscope Worker

[![deploy](https://github.com/valeriiyakushenko/Serverscope-Worker/actions/workflows/deploy.yml/badge.svg?branch=main)](https://github.com/valeriiyakushenko/Serverscope-Worker/actions/workflows/deploy.yml)
![Node.js 24](https://img.shields.io/badge/Node.js-24-5FA04E?logo=nodedotjs&logoColor=white)
![TypeScript 5](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)
![PostgreSQL 17](https://img.shields.io/badge/PostgreSQL-17-4169E1?logo=postgresql&logoColor=white)
![TypeORM 0.3](https://img.shields.io/badge/TypeORM-0.3-FE0803?logo=typeorm&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-image-2496ED?logo=docker&logoColor=white)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

The Worker is a background service. Every 15 minutes it collects the list of game servers for 16 Steam games, then keeps the online history, ranks the servers once a day and forecasts online for the week ahead.

**Live site: [serverscope.org](https://serverscope.org)**

It is one of the three parts of **Serverscope**: Worker · [BackEnd](https://github.com/valeriiyakushenko/Serverscope-BackEnd) (REST API) · [FrontEnd](https://github.com/valeriiyakushenko/Serverscope-FrontEnd) (website).

![Players online per hour in the 15 tracked games, 18 Nov – 12 Dec 2026](docs/players-by-game.png)

## How Serverscope fits together

```mermaid
flowchart LR
    steam["Steam Web API"] -->|every 15 min| worker["<b>Worker</b><br/>collect · store · rank · forecast"]
    worker -->|writes| db[("PostgreSQL")]
    db -->|reads| api["BackEnd<br/>REST API"]
    api <-->|cache · rate limits| redis[("Redis")]
    api -->|HTTP| web["FrontEnd<br/>website"]

    classDef current fill:#257de0,stroke:#1757ac,color:#ffffff
    class worker current
```

The Worker is the only part that calls Steam and writes collected data. The BackEnd only reads those tables, and the website talks only to the BackEnd. The parts share no code: they are linked only by the database and HTTP.

## What it does

**Collects only servers with players, on purpose.** Steam's server list is full of fake servers that copy popular names and cannot be joined from the game. One request returns at most 10,000 servers and the API has no offset. Most fakes are always empty, so every request adds `\empty\1` ("not empty") and the Worker stores only servers with at least one player. A server missing from the answer counts as offline. The full list was tested on 18 Nov 2026. Without the filter, 8 of the 15 games hit the 10,000 limit, and DayZ alone took 94 requests and 253 s for 330,268 servers, most of them empty farms. That does not fit into a 15-minute cycle. On 11–12 Dec 2026 a collection stored 21–30 thousand servers, depending on the time of day.

**Gets the full list when a game still hits the limit.** Even with only non-empty servers, Counter-Strike: Source and Counter-Strike 2 return 10,000. For these games the Worker splits the request into parts that do not overlap: by region, then by the most common map, then by a tag that halves the part. It stops when no part reaches the limit, or after 100 requests, and merges the answers by address. For Counter-Strike: Source on 18 Nov 2026 this took 48 requests and 92 s. Of 120,929 servers, 120,738 on 286 IPs were farms and 191 real servers remained.

**Leaves farms out of the totals.** In Counter-Strike 2, Counter-Strike: Source and Counter-Strike 1.6 some IPs list servers with invented players. The Worker marks such an IP for 7 days when one answer shows an impossible player count, too many servers, or many servers that are all full, or when a whole day looks invented: every server full, or one player on each. Marked servers do not enter the online of the game, its maps and regions, the ratings, forecasts and events. Counter-Strike 2 farms are still saved and can be found by search. Farms of Counter-Strike: Source are not saved, only counted. Farms of Counter-Strike 1.6 are also left out of the request to Steam, so that they do not push real servers out of the answer.

**Asks for one version of Counter-Strike 1.6.** Without it the farms of the game fill the answer. Servers of other versions are not in the list. Servers on `169.254.*` addresses are not saved either: such an address lives for less than a day.

**Counts one server once.** Some networks show one server under several addresses with the same name. In Counter-Strike 2 such a name counts once in the totals and has one place in rating v2. The networks are listed in `COPY_NETWORKS`.

**Stores the history in tiers.** Each 15-minute point is written as it arrives; a failed write is repeated twice. After the collection at the top of each hour, the Worker rolls the points up into hours, and finished days into days:

| Table | One row | Kept | Partitioned |
|---|---|---|---|
| `online_raw` | server × 15-minute collection | 48 hours | by day |
| `online_hourly` | server × hour: sum, max, number of collections | 90 days | by month |
| `online_daily` | server × UTC day | forever | — |
| `game_hourly` | game × hour | forever | — |
| `map_hourly` | game × map × hour | 90 days | by month |
| `region_hourly` | game × region × hour | forever | — |

Old data leaves by dropping a whole partition, never by `DELETE`, so cleanup leaves no dead rows to vacuum. Every rollup is idempotent and resumes from a stored watermark. On 12 Dec 2026 the tiers held the whole history at hourly resolution plus 48 hours of raw points in 2.6 GB. The old flat table, which is no longer written, held the same 30 days of 15-minute points in 7.9 GB. The online charts in the API and on the website are read from the tiers.

**Ranks servers every day.** The places in the API and on the website come from rating v2 since 20 Dec 2026. Rating v1 is still computed: daily uptime, popularity and stability come from it. Both run after 00:10 UTC, separately for each game:

- **v1** uses one day of data. $M$ is the median players per hour and $E$ the number of empty 15-minute slots. $P$ is the server's average place in the last three ratings, scaled from 1 (first) to 0 (last):

```math
\text{score}_{v1} = 0.5\cdot\frac{M}{M_{\max}} + 0.25\cdot\Bigl(1-\frac{E}{96}\Bigr) + 0.25\cdot P
```

- **v2** uses seven days and is built to resist boosted online. $L$ is the median of daily average players over 7 days, $U$ the share of collections with players, $L_{\text{ref}}$ the 99th percentile of $L$ in the game, and $\pi$ the penalty for anomaly flags, 1 or 0 (see below):

```math
z = \frac{\ln(1+L)}{\ln(1+L_{\text{ref}})}, \qquad \text{score}_{v2} = (0.75\,z + 0.25\,U)\,(1-\pi)
```

Both were tested on Rust data from 4 Dec 2026 by inserting a fake server. A server that reports 5,000 players for one day takes 1st place in v1 and moves the rest of the top 100 by 34 places on average. In v2 it does not move at all, because boosting the median needs at least 4 days out of 7. Day to day, v2 is also steadier: recomputed on real data from 26 Nov to 4 Dec, 93% of the top 100 stayed in the top 100 the next day, against 75% in v1.

**Flags suspicious online.** Every night the Worker checks the day that has just ended and stores every hit with its numbers and a reason:

| Rule | Class | Fires when |
|---|---|---|
| `cap` | hard | at least 4 collections show clearly more players than the server's own limit allows |
| `flat` | hard | online stays within one player all day, and the server is not simply full |
| `bots` | soft | bots make up at least 80% of online |
| `spike_up` | soft | online jumps far above the same hour of the previous 7 days, and the whole game did not jump with it |

A hard rule that fires on at least 2 of the last 7 days sets $\pi = 1$: the v2 score becomes 0 and the server goes to the end of the list. `flat` days with 1–3 players do not count, because a small server can honestly stand still. Soft flags only explain what happened and do not change the rating.

**Forecasts online for 168 hours.** Right after the rating, the Worker forecasts each of the 16 games and the top 100 servers of each game by rating v2. It uses four models: seasonal naive with a daily and a weekly season (SN24, SN168), and additive Holt–Winters with the same seasons (HW24, HW168):

```math
\hat y_{T+k} = \max\bigl(0,\ \ell_T + k\,b_T + s_{(T+k) \bmod m}\bigr), \qquad m \in \{24, 168\}
```

The smoothing parameters $(\alpha, \beta, \gamma)$ are picked from a grid of 204 sets. The criterion is the error of 1–24-hour forecasts, not just the next hour. An hour without a collection counts as missing data, not as zero players. Accuracy was checked with a rolling origin on data up to 10 Dec 2026: 58 forecast origins, and 30 for HW168, which needs two weeks of history. On the 7–24 h horizon for games, the MASE was 0.59 for HW168, 0.62 for SN168, 0.91 for HW24 and 1.01 for SN24. Below 1 means the model beats "same hour yesterday". The API and the website show the forecast for 7 days ahead for a game and 24 hours ahead for a server.

![DayZ: 6-day forecast of HW168 and SN24 against the actual online](docs/forecast-dayz.png)

**Finds fast-growing servers.** After the forecasts the Worker compares each server's average online of the last 3 days with its best 3 days of the 5 weeks that ended a week ago. A server gets on the list when it grew at least 1.5 times and still keeps the level. It is a separate list and does not change the rating. Counter-Strike 2 is left out, because boosted servers got into its list, and so is Counter-Strike 1.6: it was added later and has no earlier weeks to compare with.

**Records events for webhooks.** The Worker writes an event when a top-100 server of a game goes offline or comes back, when a server enters the top 10 of rating v2, and when an anomaly flag becomes active. The BackEnd delivers these events to subscribers. If Steam returns a list more than a quarter shorter than the largest one of the last hour, the Worker treats it as cut short and marks no server offline.

**Does not trip over itself.** Each job runs under a PostgreSQL advisory lock, and a slot that is already collected is skipped. A second Worker on the same database or a slow previous run cannot write points twice. A failed game, rating or forecast is logged and does not stop the others.

## Schedule

| When (UTC) | Job |
|---|---|
| every 15 min | collect all 16 games |
| after the `:00` collection | 24-hour chart caches, then rollups and partition drops |
| 00:10 daily | rating v1, anomaly flags, rating v2, forecasts for games and top-100 servers, then fast-growing servers |

## Quick start

You need Node.js 24 (the version in the Docker image), PostgreSQL (the live site runs 17) and a [Steam Web API key](https://steamcommunity.com/dev/apikey).

```bash
git clone https://github.com/valeriiyakushenko/Serverscope-Worker.git
cd Serverscope-Worker
npm ci
cp .env.example .env               # fill in the database and the Steam key
npm run build
node dist/scripts/seedGames.js     # runs migrations, adds the 16 games
npm start                          # first collection at the next quarter hour
```

`npm run dev` starts it with auto-restart. `npm test` builds the project and runs the unit tests: splitting of server lists, both ratings, forecasts, anomaly rules, fast-growing servers, events and partition boundaries. The formulas are checked against an independent reference calculation in [`test-reference`](test-reference).

> Run one Worker per database. It applies migrations on start and collects on schedule, so point it at your own database, not a shared one.

<details>
<summary><b>Environment variables</b></summary>

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `DB_HOST` | no | `localhost` | PostgreSQL host |
| `DB_PORT` | no | `5432` | PostgreSQL port |
| `DB_USERNAME` | yes | — | database user |
| `DB_PASSWORD` | yes | — | database password |
| `DB_NAME` | yes | — | database name |
| `STEAM_API_KEY` | yes | — | Steam Web API key |
| `COPY_NETWORKS` | no | empty | parts of server names separated by `;`: networks that list one server under many addresses, each name counts once in the totals and ratings of Counter-Strike 2 |
| `NODE_ENV` | no | — | `development` logs every SQL query |

</details>

<details>
<summary><b>Docker and deployment</b></summary>

The image is built in two stages. The first runs `npm ci` and `npm test`, so a failing test means no image. The final image has only production dependencies and `dist/`, and runs as the `node` user with logs in `/app/logs`.

```bash
docker build -t serverscope-worker .
docker run -d --env-file .env -v "$PWD/logs:/app/logs" serverscope-worker
```

Development happens in `dev`. A push to `main` is a deploy: [GitHub Actions](.github/workflows/deploy.yml) builds the image and publishes it to GitHub Container Registry. On the server, Watchtower installs the new image in minutes when no collection, rating or forecast is running.

</details>

<details>
<summary><b>Tracked games</b></summary>

DayZ, Rust, Arma 3, Unturned, Valheim, Enshrouded, 7 Days to Die, Hell Let Loose, Soulmask, V Rising, ARK: Survival Evolved, Garry's Mod, Counter-Strike 1.6, Counter-Strike: Source, Team Fortress 2, Counter-Strike 2. The list is in [`src/config/games.ts`](src/config/games.ts).

</details>

<details>
<summary><b>Database tables</b></summary>

The Worker owns the schema of the collected data. It changes only through migrations in [`src/migrations`](src/migrations), which are tracked in `worker_migrations` and applied on start.

| Table | What it holds |
|---|---|
| `games` | the 16 games, current players and servers, last 24 hours by hour |
| `servers` | one row per `(ip, query_port)`: name, map, players, bots, rank, online flag |
| `online_records` | the old flat table of 15-minute points, no longer written or read |
| `online_raw`, `online_hourly`, `online_daily`, `game_hourly`, `map_hourly`, `region_hourly` | the tiered history above |
| `storage_state` | how far each tier is rolled up |
| `server_rankings` | rating v1, one row per server per day |
| `server_rankings_v2` | rating v2, one row per ranked server per day |
| `anomaly_flags` | one row per server (or game), day and rule that fired, with a reason |
| `forecasts` | one row per series, model and forecast time, with 168 hourly values in an array |
| `fast_growing_servers` | the daily list of fast-growing servers per game |
| `events` | what the API sends to webhooks: top-100 servers going offline or back online, top-10 entries, new anomalies; 7 days |

</details>

## Project structure

```
src/
  index.ts          entry point: migrations, schedule, advisory locks
  api/              Steam Web API client
  config/           database connection, tracked games
  entities/         TypeORM entities of the original tables
  jobs/             collection, chart caches, daily rating
  migrations/       schema changes
  services/         parsing and saving, ratings, forecasts, anomaly rules, events, tiered storage
  scripts/          one-off tools: seeding games, storage measurements
```

## License

[MIT](LICENSE)

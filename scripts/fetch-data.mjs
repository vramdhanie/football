#!/usr/bin/env node
/**
 * Fetches all data for the tracked teams from api.football-data.org (v4)
 * and writes static JSON files into public/data/.
 *
 * Runs at build time (GitHub Actions) or locally — never in the browser,
 * so the API token stays private.
 *
 * Free tier: 10 calls/minute. We throttle to 1 call per 6.5s, so a full
 * run (~21 calls) takes ~2.5 minutes.
 *
 * Usage:  FOOTBALL_DATA_TOKEN=xxx node scripts/fetch-data.mjs
 * (also reads .env.local / .env in the project root)
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = path.join(ROOT, "public", "data");
const API_BASE = "https://api.football-data.org/v4";
const THROTTLE_MS = 6500;
// How far back/forward we ask for matches. 360 days total keeps us under
// the API's 366-day range cap while covering last season's tail and the
// upcoming season's fixtures as they are released.
const DAYS_BACK = 120;
const DAYS_FORWARD = 240;

async function loadEnvVar(name) {
  if (process.env[name]) return process.env[name];
  for (const file of [".env.local", ".env"]) {
    try {
      const text = await readFile(path.join(ROOT, file), "utf8");
      const match = text.match(new RegExp(`^${name}=(.+)$`, "m"));
      if (match) return match[1].trim().replace(/^["']|["']$/g, "");
    } catch {
      // file doesn't exist — keep looking
    }
  }
  return null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isoDate(daysFromNow) {
  const d = new Date(Date.now() + daysFromNow * 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

let callCount = 0;

async function apiGet(token, endpoint) {
  if (callCount > 0) await sleep(THROTTLE_MS);
  callCount++;
  const url = `${API_BASE}${endpoint}`;
  console.log(`[${callCount}] GET ${url}`);
  let res = await fetch(url, { headers: { "X-Auth-Token": token } });
  if (res.status === 429) {
    const retryAfter = Number(res.headers.get("Retry-After") ?? 60);
    console.warn(`  rate limited, retrying in ${retryAfter + 1}s`);
    await sleep((retryAfter + 1) * 1000);
    res = await fetch(url, { headers: { "X-Auth-Token": token } });
  }
  if (!res.ok) {
    throw new Error(`GET ${endpoint} failed: ${res.status} ${await res.text()}`);
  }
  return res.json();
}

// Optional secondary source: api-football.com. Its free plan (100 req/day,
// also 10 req/min) includes players/squads, which football-data.org has
// moved to a paid add-on. Only used when API_FOOTBALL_KEY is configured.
async function apiFootballGet(key, endpoint) {
  await sleep(THROTTLE_MS);
  callCount++;
  const url = `https://v3.football.api-sports.io${endpoint}`;
  console.log(`[${callCount}] GET ${url}`);
  const res = await fetch(url, { headers: { "x-apisports-key": key } });
  if (!res.ok) {
    throw new Error(`GET ${endpoint} failed: ${res.status} ${await res.text()}`);
  }
  const data = await res.json();
  // api-football reports auth/quota problems as 200s with an errors payload
  const apiErrors = Array.isArray(data.errors) ? data.errors : Object.values(data.errors ?? {});
  if (apiErrors.length > 0) {
    throw new Error(`GET ${endpoint} returned errors: ${apiErrors.join("; ")}`);
  }
  return data;
}

function ageFromDob(dateOfBirth) {
  if (!dateOfBirth) return null;
  const dob = new Date(dateOfBirth);
  const now = new Date();
  let age = now.getFullYear() - dob.getFullYear();
  const beforeBirthday =
    now.getMonth() < dob.getMonth() ||
    (now.getMonth() === dob.getMonth() && now.getDate() < dob.getDate());
  return beforeBirthday ? age - 1 : age;
}

/**
 * Builds the week-by-week standings history from a full season of matches:
 * one table snapshot per matchday N, computed from every finished match
 * with matchday <= N. Recomputed from scratch on every fetch, so late-played
 * postponed matches retroactively correct the snapshot of their matchday.
 *
 * Sorted by points, goal difference, goals for. This matches the official
 * tie-break in England/Germany/France; Spain and Italy use head-to-head
 * records for level teams, so a historical snapshot there can occasionally
 * order level teams differently than the official table did.
 */
function computeStandingsHistory(matches) {
  const finished = matches.filter(
    (m) =>
      (m.status === "FINISHED" || m.status === "AWARDED") &&
      Number.isInteger(m.matchday) &&
      m.score?.fullTime?.home != null &&
      m.score?.fullTime?.away != null,
  );
  if (finished.length === 0) return null;
  const latest = Math.max(...finished.map((m) => m.matchday));

  // Every team in the season, from all fixtures — so teams that haven't
  // played by matchday N still appear in that snapshot on zero points.
  const teams = new Map();
  for (const m of matches) {
    for (const t of [m.homeTeam, m.awayTeam]) {
      if (t?.id && !teams.has(t.id)) {
        teams.set(t.id, {
          id: t.id,
          name: t.name,
          shortName: t.shortName ?? null,
          tla: t.tla ?? null,
          crest: t.crest ?? null,
        });
      }
    }
  }

  const snapshots = [];
  for (let md = 1; md <= latest; md++) {
    const rows = new Map();
    for (const team of teams.values()) {
      rows.set(team.id, {
        position: 0,
        team,
        playedGames: 0,
        won: 0,
        draw: 0,
        lost: 0,
        points: 0,
        goalsFor: 0,
        goalsAgainst: 0,
        goalDifference: 0,
      });
    }
    for (const m of finished) {
      if (m.matchday > md) continue;
      const home = rows.get(m.homeTeam.id);
      const away = rows.get(m.awayTeam.id);
      if (!home || !away) continue;
      const hg = m.score.fullTime.home;
      const ag = m.score.fullTime.away;
      home.playedGames++;
      away.playedGames++;
      home.goalsFor += hg;
      home.goalsAgainst += ag;
      away.goalsFor += ag;
      away.goalsAgainst += hg;
      if (hg > ag) {
        home.won++;
        home.points += 3;
        away.lost++;
      } else if (hg < ag) {
        away.won++;
        away.points += 3;
        home.lost++;
      } else {
        home.draw++;
        away.draw++;
        home.points++;
        away.points++;
      }
    }
    const table = [...rows.values()];
    for (const r of table) r.goalDifference = r.goalsFor - r.goalsAgainst;
    table.sort(
      (a, b) =>
        b.points - a.points ||
        b.goalDifference - a.goalDifference ||
        b.goalsFor - a.goalsFor ||
        a.team.name.localeCompare(b.team.name),
    );
    table.forEach((r, i) => {
      r.position = i + 1;
    });
    snapshots.push({ matchday: md, table });
  }
  return { latestMatchday: latest, snapshots };
}

async function writeJson(filename, data) {
  const file = path.join(DATA_DIR, filename);
  await writeFile(file, JSON.stringify(data, null, 1));
  console.log(`  wrote ${path.relative(ROOT, file)}`);
}

async function main() {
  const token = await loadEnvVar("FOOTBALL_DATA_TOKEN");
  const apiFootballKey = await loadEnvVar("API_FOOTBALL_KEY");
  if (!token) {
    console.error(
      "Missing FOOTBALL_DATA_TOKEN. Get a free key at https://www.football-data.org/client/register\n" +
        "then export it or put FOOTBALL_DATA_TOKEN=... in .env.local",
    );
    process.exit(1);
  }

  const config = JSON.parse(
    await readFile(path.join(ROOT, "src", "config", "teams.json"), "utf8"),
  );
  const teams = config.teams;
  const leagueCodes = Object.keys(config.leagues);

  await mkdir(DATA_DIR, { recursive: true });

  const errors = [];

  // 1. League standings (one call per league)
  for (const code of leagueCodes) {
    try {
      const data = await apiGet(token, `/competitions/${code}/standings`);
      await writeJson(`standings-${code}.json`, {
        competition: data.competition,
        season: data.season,
        standings: data.standings,
      });
    } catch (err) {
      errors.push(`standings ${code}: ${err.message}`);
      console.error(`  FAILED: ${err.message}`);
    }
  }

  // 2. Top scorers per league. Early in the season (or during the summer
  // break) the current-season list is empty, so fall back to the previous
  // season — the stored response carries its own `season` field, which the
  // UI uses to label the list.
  for (const code of leagueCodes) {
    try {
      let data = await apiGet(token, `/competitions/${code}/scorers`);
      if ((data.scorers ?? []).length === 0 && data.season?.startDate) {
        const prevSeason = Number(data.season.startDate.slice(0, 4)) - 1;
        data = await apiGet(token, `/competitions/${code}/scorers?season=${prevSeason}`);
      }
      await writeJson(`scorers-${code}.json`, {
        competition: data.competition,
        season: data.season,
        scorers: data.scorers,
      });
    } catch (err) {
      errors.push(`scorers ${code}: ${err.message}`);
      console.error(`  FAILED: ${err.message}`);
    }
  }

  // 2b. Fixtures across every competition — feeds the spoiler-free
  // "This Week" schedule (last week's matches included, since watching
  // them can take all week). CL has no standings call above, so it is
  // added here explicitly. The API ignores dateFrom/dateTo on this
  // endpoint (the filters echo only the season), so we take the whole
  // season and slim to the window ourselves.
  for (const code of [...leagueCodes, "CL"]) {
    try {
      const data = await apiGet(token, `/competitions/${code}/matches`);
      const from = isoDate(-8);
      // Generous forward window so international breaks still leave the
      // page something to show ("next fixtures on ...").
      const to = isoDate(30);
      const matches = (data.matches ?? []).filter(
        (m) => m.utcDate >= from && m.utcDate <= `${to}T23:59:59Z`,
      );
      await writeJson(`fixtures-${code}.json`, {
        competition: data.competition,
        fetchedAt: new Date().toISOString(),
        matches,
      });
      // Same full-season response also yields the standings-history
      // snapshots for the time slider (domestic leagues only — the CL
      // league phase has no meaningful week-by-week domestic table here).
      if (code !== "CL") {
        const history = computeStandingsHistory(data.matches ?? []);
        if (history) {
          await writeJson(`standings-history-${code}.json`, {
            competition: data.competition,
            fetchedAt: new Date().toISOString(),
            ...history,
          });
        }
      }
    } catch (err) {
      errors.push(`fixtures ${code}: ${err.message}`);
    }
  }

  // 3. Per team: profile, normalized squad, then matches.
  // football-data.org returns an empty squad on the free tier (paid "deep
  // data" add-on), so when API_FOOTBALL_KEY is configured we fill the squad
  // from api-football.com instead. Either way the UI reads squad-{id}.json.
  const dateFrom = isoDate(-DAYS_BACK);
  const dateTo = isoDate(DAYS_FORWARD);
  for (const team of teams) {
    let fdSquad = [];
    try {
      const profile = await apiGet(token, `/teams/${team.id}`);
      await writeJson(`team-${team.id}.json`, profile);
      fdSquad = profile.squad ?? [];
    } catch (err) {
      errors.push(`team ${team.slug}: ${err.message}`);
      console.error(`  FAILED: ${err.message}`);
    }
    try {
      let players = null;
      let source = null;
      if (fdSquad.length > 0) {
        source = "football-data.org";
        players = fdSquad.map((p) => ({
          id: p.id,
          name: p.name,
          position: p.position ?? null,
          number: p.shirtNumber ?? null,
          age: ageFromDob(p.dateOfBirth),
          nationality: p.nationality ?? null,
          photo: null,
        }));
      } else if (apiFootballKey) {
        source = "api-football.com";
        const data = await apiFootballGet(
          apiFootballKey,
          `/players/squads?team=${team.apiFootballId}`,
        );
        players = (data.response?.[0]?.players ?? []).map((p) => ({
          id: p.id,
          name: p.name,
          position: p.position ?? null,
          number: p.number ?? null,
          age: p.age ?? null,
          nationality: null,
          photo: p.photo ?? null,
        }));
      }
      if (players) {
        await writeJson(`squad-${team.id}.json`, { source, players });
      }
    } catch (err) {
      errors.push(`squad ${team.slug}: ${err.message}`);
      console.error(`  FAILED: ${err.message}`);
    }
    try {
      const matches = await apiGet(
        token,
        `/teams/${team.id}/matches?dateFrom=${dateFrom}&dateTo=${dateTo}&limit=200`,
      );
      await writeJson(`matches-${team.id}.json`, { matches: matches.matches });
    } catch (err) {
      errors.push(`matches ${team.slug}: ${err.message}`);
      console.error(`  FAILED: ${err.message}`);
    }
  }

  await writeJson("meta.json", {
    lastUpdated: new Date().toISOString(),
    teamIds: teams.map((t) => t.id),
  });

  if (errors.length > 0) {
    console.error(`\nCompleted with ${errors.length} error(s):`);
    for (const e of errors) console.error(`  - ${e}`);
    // Exit non-zero only if everything failed — partial data is still
    // worth deploying (stale files for the failed pieces remain in place).
    if (errors.length >= leagueCodes.length * 2 + teams.length * 3) process.exit(1);
  } else {
    console.log(`\nDone: ${callCount} API calls, all successful.`);
  }
}

main();

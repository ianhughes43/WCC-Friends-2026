// Reporting-only endpoint. Calculations copied from the 2026-12-03 website source.
import { getBootstrap, getEntryEventPicks, getEntryHistory, getEventLive, getFixtures, getLeague } from "../../fpl";
import { projectAutoSubs } from "../../autoSubs";
import type { EntryHistoryResponse, FplEvent, LeagueStanding } from "../../types";
export const dynamic = "force-dynamic";
const leagueId = process.env.FPL_LEAGUE_ID || "658721";
const SQUID_START_GW = 4;
const SQUID_FINAL_GW = 32;
type HistoryBundle = {
  manager: LeagueStanding;
  history: EntryHistoryResponse;
};

type Elimination = {
  gw: number;
  entry: number;
  team: string;
  manager: string;
  points: number;
  transferCost: number;
  squidPoints: number;
  startingGoals?: number;
  tieBreaker?: { method: "goals" | "conceded"; opponents: { team: string; goals: number; conceded?: number }[] };
};

type PendingTie = {
  gw: number;
  points: number;
  managers: {
    entry: number;
    team: string;
    manager: string;
    points: number;
    transferCost: number;
    squidPoints: number;
    startingGoals?: number;
    startingConceded?: number;
  }[];
};

function transferCost(row: unknown) {
  if (!row || typeof row !== "object") return 0;
  const value = (row as { event_transfers_cost?: unknown }).event_transfers_cost;
  return typeof value === "number" ? value : 0;
}

type Major = {
  id: number;
  name: string;
  gw1: number;
  gw2: number;
};

type MajorRow = {
  entry: number;
  team: string;
  manager: string;
  overallRank: number;
  gw1: number | null;
  gw2: number | null;
  gw1Raw: number | null;
  gw2Raw: number | null;
  gw1Hit: number;
  gw2Hit: number;
  total: number | null;
};

const MAJORS: Major[] = [
  { id: 1, name: "Major 1", gw1: 6, gw2: 7 },
  { id: 2, name: "Major 2", gw1: 13, gw2: 14 },
  { id: 3, name: "Major 3", gw1: 23, gw2: 24 },
  { id: 4, name: "Major 4", gw1: 31, gw2: 32 },
];

const TOUR_POINTS = [10, 7, 5, 3, 2, 1];

function eventFinished(events: FplEvent[], gw: number) {
  return events.find((event) => event.id === gw)?.finished ?? false;
}

function getScore(
  bundle: HistoryBundle,
  gw: number,
  currentEvent: FplEvent,
  liveScores: Record<number, number>
) {
  const historyRow = bundle.history.current.find((row) => row.event === gw);
  const hit = historyRow?.event_transfers_cost ?? 0;
  // FPL's displayed GW player points and the transfer penalty are separate.
  const raw =
    gw === currentEvent.id && !currentEvent.finished &&
    typeof liveScores[bundle.manager.entry] === "number"
      ? liveScores[bundle.manager.entry]
      : historyRow?.points ?? null;
  return { raw, hit, net: raw === null ? null : raw - hit };
}

function rankMajor(rows: MajorRow[]) {
  return [...rows]
    .filter((row) => row.total !== null)
    .sort((a, b) => {
      const totalDiff = (b.total ?? -1) - (a.total ?? -1);
      if (totalDiff) return totalDiff;
      const gw2Diff = (b.gw2 ?? -1) - (a.gw2 ?? -1);
      if (gw2Diff) return gw2Diff;
      return a.overallRank - b.overallRank;
    });
}

function unresolvedTopSixTie(rows: MajorRow[]) {
  const ranked = rankMajor(rows);
  for (let i = 0; i < Math.min(ranked.length - 1, 6); i += 1) {
    const a = ranked[i];
    const b = ranked[i + 1];
    if (a.total === b.total && a.gw2 === b.gw2) return true;
  }
  return false;
}


async function squidReport(standings: LeagueStanding[], events: FplEvent[], currentEvent: FplEvent, histories: HistoryBundle[], liveScores: Record<number, number>) {
  // Use the most recent passed deadline, with the bootstrap current event as
  // a fallback if the API omits deadlines. Never process the active GW.
  const now = Date.now();
  const startedEvents = events
    .filter((event) => Number.isFinite(Date.parse(event.deadline_time)) && Date.parse(event.deadline_time) <= now)
    .sort((a, b) => b.id - a.id);
  const activeEvent = startedEvents[0] || currentEvent;
  const activeGwId = activeEvent.id;
  // Eliminate only after FPL has finalised the Gameweek, including
  // automatic substitutions and final points checks. A completed fixture
  // list or a published history row is NOT evidence of finalisation.
  // FPL's official event.finished flag marks the Gameweek as closed.
  // Do not rely on data_checked: it may remain false after the final
  // Gameweek scores and automatic substitutions have been published.
  // Crucially, fixture completion alone must NEVER trigger elimination.
  // A Gameweek is safe to settle only when FPL explicitly marks it
  // finished, or FPL has officially moved it to its PREVIOUS event.
  // Neither elapsed deadlines nor finished fixtures qualify.
  const isFinalised = (event: FplEvent): boolean =>
    event.finished === true ||
    (event.is_previous === true && events.some((next) => next.id > event.id && next.is_current === true));
  const activeGwClosed = isFinalised(activeEvent);
  const completedSquidGws = events
    .filter((event) =>
      event.id >= SQUID_START_GW &&
      event.id <= SQUID_FINAL_GW &&
      event.id <= activeGwId &&
      isFinalised(event)
    )
    .map((event) => event.id)
    .sort((a, b) => a - b);

  // Use the original starting XI (positions 1–11), not the bench.
  // Captaincy does not multiply goals or goals conceded.
  type PlayerStats = { goals: number; conceded: number };
  const statsCache = new Map<number, Map<number, PlayerStats> | null>();
  async function startingStats(entry: number, gw: number): Promise<{ goals: number; conceded: number } | null> {
    if (!statsCache.has(gw)) {
      try {
        const live = await getEventLive(gw);
        statsCache.set(gw, new Map(live.elements.map((p) => {
          const stats = p.stats as typeof p.stats & { goals_scored?: number; goals_conceded?: number };
          return [p.id, { goals: stats.goals_scored ?? 0, conceded: stats.goals_conceded ?? 0 }];
        })));
      } catch {
        statsCache.set(gw, null);
      }
    }
    const stats = statsCache.get(gw);
    if (!stats) return null;
    try {
      const picks = await getEntryEventPicks(entry, gw);
      if (!picks?.picks || picks.picks.length < 11) return null;
      let goals = 0;
      let conceded = 0;
      for (const pick of picks.picks.filter((p) => p.position <= 11)) {
        const player = stats.get(pick.element);
        if (!player) return null;
        goals += player.goals;
        conceded += player.conceded;
      }
      return { goals, conceded };
    } catch {
      return null;
    }
  }

  const alive = new Set(standings.map((manager) => manager.entry));
  const eliminations: Elimination[] = [];
  let pendingTie: PendingTie | null = null;

  for (const gw of completedSquidGws) {
    if (gw > activeGwId || (gw === activeGwId && !activeGwClosed)) continue;
    const scores = histories
      .filter(({ manager }) => alive.has(manager.entry))
      .map(({ manager, history }) => {
        const gwHistory = history.current.find((row) => row.event === gw);
        const officialPoints = gwHistory?.points ?? null;
        const points = officialPoints;
        const cost = transferCost(gwHistory);
        return {
          entry: manager.entry,
          team: manager.entry_name,
          manager: manager.player_name,
          points,
          transferCost: cost,
          squidPoints: points === null ? null : points - cost,
        };
      })
      .filter(
        (
          result
        ): result is {
          entry: number;
          team: string;
          manager: string;
          points: number;
          transferCost: number;
          squidPoints: number;
        } => result.points !== null && result.squidPoints !== null
      );

    // Never declare an elimination from an incomplete set of manager scores.
    if (scores.length !== alive.size) break;

    const lowestScore = Math.min(...scores.map((result) => result.squidPoints));
    const lowestManagers = scores.filter((result) => result.squidPoints === lowestScore);

    let eliminationCandidates = lowestManagers;
    let tieBreaker: Elimination["tieBreaker"];
    if (lowestManagers.length > 1) {
      const statsRows = await Promise.all(lowestManagers.map(async (result) => ({
        ...result,
        startingStats: await startingStats(result.entry, gw),
      })));
      // Missing data must never trigger an elimination.
      const pendingManagers = statsRows.map(({ startingStats, ...result }) => ({
        ...result,
        startingGoals: startingStats?.goals,
        startingConceded: startingStats?.conceded,
      }));
      if (statsRows.some((result) => result.startingStats === null)) {
        pendingTie = { gw, points: lowestScore, managers: pendingManagers };
        break;
      }

      const fewestGoals = Math.min(...statsRows.map((result) => result.startingStats!.goals));
      const goalsTied = statsRows.filter((result) => result.startingStats!.goals === fewestGoals);
      if (goalsTied.length === 1) {
        eliminationCandidates = goalsTied;
        tieBreaker = {
          method: "goals",
          opponents: statsRows.map((result) => ({ team: result.team, goals: result.startingStats!.goals })),
        };
      } else {
        // Second tie-break: among managers tied for fewest goals,
        // the one whose original starting XI conceded MOST is eliminated.
        const mostConceded = Math.max(...goalsTied.map((result) => result.startingStats!.conceded));
        const concededTied = goalsTied.filter((result) => result.startingStats!.conceded === mostConceded);
        if (concededTied.length !== 1) {
          pendingTie = { gw, points: lowestScore, managers: pendingManagers };
          break;
        }
        eliminationCandidates = concededTied;
        tieBreaker = {
          method: "conceded",
          opponents: statsRows.map((result) => ({
            team: result.team,
            goals: result.startingStats!.goals,
            conceded: result.startingStats!.conceded,
          })),
        };
      }
    }

    const eliminated = eliminationCandidates[0];
    alive.delete(eliminated.entry);
    eliminations.push({
      gw,
      entry: eliminated.entry,
      team: eliminated.team,
      manager: eliminated.manager,
      points: eliminated.points,
      transferCost: eliminated.transferCost,
      squidPoints: eliminated.squidPoints,
      tieBreaker,
    });
  }

  const aliveManagers = standings.filter((manager) => alive.has(manager.entry));
  const liveGwActive =
    activeGwId >= SQUID_START_GW &&
    activeGwId <= SQUID_FINAL_GW &&
    !activeGwClosed;

  const liveRows = aliveManagers
    .map((manager) => {
      const officialPoints = liveScores[manager.entry];
      const historyRow = histories
        .find(({ manager: historyManager }) => historyManager.entry === manager.entry)
        ?.history.current.find((row) => row.event === activeGwId);
      const cost = transferCost(historyRow);
      const points = officialPoints;
      return {
        ...manager,
        points,
        transferCost: cost,
        squidPoints: typeof points === "number" ? points - cost : points,
      };
    })
    .filter((manager) => typeof manager.squidPoints === "number")
    .sort((a, b) => a.squidPoints - b.squidPoints || a.rank - b.rank);

  // Show tie-break evidence even when FPL has not yet flagged this GW as final.
  // This preview never changes alive/eliminated status.
  const provisionalTied = !activeGwClosed && liveRows.length > 1
    ? liveRows.filter((row) => row.squidPoints === liveRows[0].squidPoints)
    : [];
  const provisionalTieStats = provisionalTied.length > 1
    ? await Promise.all(provisionalTied.map(async (row) => ({
        entry: row.entry,
        team: row.entry_name,
        manager: row.player_name,
        stats: await startingStats(row.entry, activeGwId),
      })))
    : [];
  const availableTieStats = provisionalTieStats.every((row) => row.stats !== null);
  const lowestTieGoals = availableTieStats && provisionalTieStats.length
    ? Math.min(...provisionalTieStats.map((row) => row.stats!.goals))
    : null;
  const lowestGoalsRows = lowestTieGoals === null ? []
    : provisionalTieStats.filter((row) => row.stats!.goals === lowestTieGoals);
  const mostTieConceded = lowestGoalsRows.length > 1
    ? Math.max(...lowestGoalsRows.map((row) => row.stats!.conceded))
    : null;
  const likelyEliminated = lowestGoalsRows.length === 1 ? lowestGoalsRows[0]
    : mostTieConceded === null ? null
    : lowestGoalsRows.filter((row) => row.stats!.conceded === mostTieConceded).length === 1
      ? lowestGoalsRows.find((row) => row.stats!.conceded === mostTieConceded) ?? null
      : null;

  const lowestLive = liveRows.length ? liveRows[0].squidPoints : null;
  const hasStarted = completedSquidGws.length > 0 || activeEvent.id >= SQUID_START_GW;


  return { activeGwId, activeGwClosed, liveGwActive, remaining: aliveManagers.length, aliveManagers, eliminations, latestElimination: eliminations[eliminations.length - 1] ?? null, pendingTie, liveRows, provisionalTieStats, likelyEliminated, lowestLive, hasStarted };
}
function tourReport(standings: LeagueStanding[], events: FplEvent[], currentEvent: FplEvent, histories: HistoryBundle[], liveScores: Record<number, number>) {
  // Determine which Gameweeks have actually begun from their deadlines,
  // independently of delayed FPL current/finished flags or history publication.
  const now = Date.now();
  const startedGw = new Set(
    events.filter((event) => Date.parse(event.deadline_time) <= now).map((event) => event.id)
  );
  const majorRows = MAJORS.map((major) => {
    const rows = histories.map((bundle) => {
      const score1 = getScore(bundle, major.gw1, currentEvent, liveScores);
      const score2 = getScore(bundle, major.gw2, currentEvent, liveScores);
      const gw1 = score1.net;
      const gw2 = score2.net;
      return {
        entry: bundle.manager.entry,
        team: bundle.manager.entry_name,
        manager: bundle.manager.player_name,
        overallRank: bundle.manager.rank,
        gw1,
        gw2,
        gw1Raw: score1.raw,
        gw2Raw: score2.raw,
        gw1Hit: score1.hit,
        gw2Hit: score2.hit,
        total: gw1 === null && gw2 === null ? null : (gw1 ?? 0) + (gw2 ?? 0),
      } satisfies MajorRow;
    });

    const finished = eventFinished(events, major.gw2);
    const started = startedGw.has(major.gw1) || startedGw.has(major.gw2);
    // Preview opens when the preceding GW is officially closed, before
    // the first Major GW deadline. Preview is NOT scored as live.
    const preview = !started && (events.find((event) => event.id === major.gw1 - 1)?.finished ?? false);
    const ranked = rankMajor(rows);
    const unresolvedTie = finished && unresolvedTopSixTie(rows);

    return { major, rows, ranked, finished, started, preview, unresolvedTie };
  });

  const tourTable = standings.map((manager) => ({
    entry: manager.entry,
    team: manager.entry_name,
    manager: manager.player_name,
    overallRank: manager.rank,
    points: 0,
    wins: 0,
    seconds: 0,
    thirds: 0,
  }));

  const tableMap = new Map(tourTable.map((row) => [row.entry, row]));

  // Show provisional Tour Points during a live Major; they become final only
  // after its second Gameweek is finished and any exact tie is resolved.
  const liveMajor = majorRows.find((result) => result.started && !result.finished);
  for (const result of majorRows) {
    if (!result.started || result.unresolvedTie) continue;
    result.ranked.slice(0, 6).forEach((row, index) => {
      const tourRow = tableMap.get(row.entry);
      if (!tourRow) return;
      tourRow.points += TOUR_POINTS[index];
      if (index === 0) tourRow.wins += 1;
      if (index === 1) tourRow.seconds += 1;
      if (index === 2) tourRow.thirds += 1;
    });
  }

  const rankedTour = [...tourTable].sort((a, b) =>
    b.points - a.points ||
    b.wins - a.wins ||
    b.seconds - a.seconds ||
    b.thirds - a.thirds ||
    a.overallRank - b.overallRank
  );

  const currentMajor = majorRows.find((result) => result.started && !result.finished)
    || majorRows.find((result) => result.preview)
    || majorRows.find((result) => !result.started)
    || majorRows[majorRows.length - 1];


  return { standings: rankedTour, majors: majorRows, liveMajor: liveMajor?.major ?? null, currentMajor: currentMajor.major };
}
export async function GET() {
  try {
    const [bootstrap, league] = await Promise.all([
      getBootstrap(),
      getLeague(leagueId),
    ]);

    const current =
      bootstrap.events.find((event) => event.is_current) ||
      bootstrap.events.find((event) => event.is_next) ||
      bootstrap.events[0];
    const nextEvent = bootstrap.events.find((event) => event.is_next) || current;

    const histories = await Promise.all(
      league.standings.map(async (manager) => ({
        manager,
        history: await getEntryHistory(manager.entry),
      }))
    );

    const deadlinePassed = Date.now() >= Date.parse(current.deadline_time);
    const [fixtures, live] = await Promise.all([
      getFixtures(current.id).catch(() => []),
      deadlinePassed ? getEventLive(current.id).then(data => data.elements).catch(() => []) : Promise.resolve([]),
    ]);
    const picks = deadlinePassed ? await Promise.all(
      league.standings.map(manager =>
        getEntryEventPicks(manager.entry, current.id).catch(() => null)
      )
    ) : league.standings.map(() => null);
    // Projections use live player scores plus estimated substitutions.
    // Official FPL event totals are the fallback if projection inputs are unavailable.
    const projections = Object.fromEntries(league.standings.map((manager, index) => [
      manager.entry,
      deadlinePassed && !current.finished && picks[index]
        ? projectAutoSubs(picks[index]!, live, fixtures, bootstrap.elements, current.finished)
        : null,
    ]));
    // Raw player points only: Squid and Tour subtract transfer hits themselves.
    const liveScores = Object.fromEntries(league.standings.map((manager) => [
      manager.entry,
      projections[manager.entry]?.points ?? manager.event_total ?? 0,
    ]));

    const movers = league.standings
      .map((row) => ({ ...row, move: row.last_rank > 0 ? row.last_rank - row.rank : 0 }))
      .sort((a, b) => b.move - a.move);
    const biggestMover = movers[0];
    const biggestMove = biggestMover?.move ?? 0;
    const averageGw = league.standings.length
      ? Math.round(
          league.standings.reduce((sum, row) => sum + (row.event_total || 0), 0) /
            league.standings.length
        )
      : 0;


    const [squid, tour] = await Promise.all([squidReport(league.standings, bootstrap.events, current, histories, liveScores), tourReport(league.standings, bootstrap.events, current, histories, liveScores)]);
    return Response.json({ generatedAt: new Date().toISOString(), league: league.league.name, currentGameweek: current, nextDeadline: nextEvent, provisional: !current.finished, overall: { averageGw, biggestMover, biggestMove, standings: movers.map(row => ({ ...row, displayedGwPoints: liveScores[row.entry], projectedTotal: row.total + (projections[row.entry]?.autoSubDelta ?? 0), projectionAvailable: projections[row.entry] !== null })) .sort((a,b) => a.rank - b.rank) }, squid, tour }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Report unavailable" }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}

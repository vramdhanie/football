"use client";

import { useEffect, useState } from "react";

import EmptyState from "@/components/EmptyState";
import StandingsTable from "@/components/StandingsTable";
import { LEAGUE_CODES, LEAGUES, type LeagueCode } from "@/config/teams";
import { useJson, useStandingsHistories } from "@/lib/data";
import type { StandingsFile, StandingsHistoryFile } from "@/lib/types";

/** null = "Now": the live, official table. A number = "after matchday N". */
type SliderValue = number | null;

function LeagueStandings({
  code,
  history,
  matchday,
}: {
  code: LeagueCode;
  history: StandingsHistoryFile | null;
  matchday: SliderValue;
}) {
  const { data, loading } = useJson<StandingsFile>(`/data/standings-${code}.json`);
  const liveTable = data?.standings.find((s) => s.type === "TOTAL")?.table;

  // Historical view: clamp to this league's latest snapshot (leagues are a
  // matchday or two apart, and the slider spans the furthest one).
  let table = liveTable;
  let shownMatchday: number | null = null;
  if (matchday !== null && history) {
    const clamped = Math.min(matchday, history.latestMatchday);
    table = history.snapshots.find((s) => s.matchday === clamped)?.table ?? liveTable;
    shownMatchday = clamped;
  }

  const notStarted = !!table && table.length > 0 && table.every((r) => r.playedGames === 0);

  return (
    <section>
      <h2 className="mb-3 flex items-baseline gap-2 text-lg font-semibold">
        {LEAGUES[code].name}
        <span className="text-xs font-normal text-neutral-500">{LEAGUES[code].country}</span>
        {shownMatchday !== null && (
          <span className="ml-auto rounded-md bg-sky-400/10 px-2 py-0.5 text-xs font-normal text-sky-300">
            after matchday {shownMatchday}
          </span>
        )}
      </h2>
      {!table ? (
        <EmptyState loading={loading} />
      ) : (
        <>
          {notStarted && (
            <p className="mb-3 text-sm text-neutral-500">
              The season hasn&apos;t started yet
              {data?.season?.startDate
                ? ` — first matchday around ${new Date(data.season.startDate).toLocaleDateString(undefined, { day: "numeric", month: "long" })}`
                : ""}
              . Showing the {table.length} participating clubs.
            </p>
          )}
          <StandingsTable table={table} />
        </>
      )}
    </section>
  );
}

function TimeSlider({
  max,
  value,
  onChange,
}: {
  max: number;
  value: SliderValue;
  onChange: (v: SliderValue) => void;
}) {
  // Stick just below the site nav, whose height varies when it wraps.
  const [navHeight, setNavHeight] = useState(57);
  useEffect(() => {
    const measure = () =>
      setNavHeight(document.querySelector("header")?.offsetHeight ?? 57);
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);

  // Slider positions 1..max are matchdays; max+1 is "Now" (official table).
  const sliderValue = value ?? max + 1;
  const stops = Array.from({ length: max + 1 }, (_, i) => i + 1);
  // Tick centers must follow the thumb, which travels (width - thumbW),
  // not the full track. 16px matches the default range thumb.
  const THUMB = 16;
  const tickLeft = (v: number) =>
    `calc(${THUMB / 2}px + (100% - ${THUMB}px) * ${(v - 1) / max})`;
  // Label matchday 1, every 5th, and the "Now" stop; ticks for the rest.
  // Stays legible even at 38 matchdays by May.
  const labelFor = (v: number) =>
    v > max ? "Now" : v === 1 || v % 5 === 0 ? String(v) : null;

  return (
    <div
      className="sticky z-10 -mx-4 border-b border-white/10 bg-[#0a0e14]/90 px-4 pb-1 pt-3 backdrop-blur"
      style={{ top: navHeight }}
    >
      <div className="mx-auto flex max-w-5xl items-start gap-4">
        <div className="min-w-0 flex-1">
          <input
            type="range"
            min={1}
            max={max + 1}
            step={1}
            value={sliderValue}
            onChange={(e) => {
              const v = Number(e.target.value);
              onChange(v > max ? null : v);
            }}
            aria-label="Standings as of matchday"
            className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-white/15 accent-sky-400"
          />
          <div className="relative mt-1.5 h-5">
            {stops.map((v) => {
              const active = v === sliderValue;
              const label = labelFor(v);
              return (
                <button
                  key={v}
                  onClick={() => onChange(v > max ? null : v)}
                  tabIndex={-1}
                  aria-hidden
                  title={v > max ? "Live table" : `Matchday ${v}`}
                  className="absolute top-0 flex -translate-x-1/2 cursor-pointer flex-col items-center"
                  style={{ left: tickLeft(v) }}
                >
                  <span
                    className={`h-1.5 w-px ${active ? "bg-sky-400" : "bg-white/25"}`}
                  />
                  {label && (
                    <span
                      className={`mt-0.5 text-[10px] leading-none tabular-nums ${
                        active ? "font-medium text-sky-300" : "text-neutral-500"
                      }`}
                    >
                      {label}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
        <button
          onClick={() => onChange(null)}
          className={`w-32 shrink-0 rounded-md px-2 py-1 text-right text-sm tabular-nums transition-colors ${
            value === null
              ? "font-medium text-white"
              : "text-sky-300 hover:bg-white/5"
          }`}
          title={value === null ? "Showing the live table" : "Jump back to the live table"}
        >
          {value === null ? "Now" : `Matchday ${value}`}
        </button>
      </div>
    </div>
  );
}

export default function StandingsPage() {
  const { data: histories } = useStandingsHistories();
  const [matchday, setMatchday] = useState<SliderValue>(null);

  const maxMatchday = Math.max(
    0,
    ...Object.values(histories ?? {}).map((h) => h.latestMatchday),
  );

  return (
    // The slider is a direct child of this container so `sticky` can carry
    // it the full height of the page, not just its header section.
    <div className="space-y-10">
      <h1 className="text-xl font-semibold">Standings</h1>
      {maxMatchday > 0 && (
        <TimeSlider max={maxMatchday} value={matchday} onChange={setMatchday} />
      )}
      {maxMatchday > 0 && (
        <p className="!mt-3 text-xs text-neutral-500">
          Drag the slider to replay the season week by week. Historical tables are
          computed from match results (points, then goal difference, then goals
          scored), so in leagues that break ties head-to-head they can differ
          slightly from the official table of that week.
        </p>
      )}
      {LEAGUE_CODES.map((code) => (
        <LeagueStandings
          key={code}
          code={code}
          history={histories?.[code] ?? null}
          matchday={matchday}
        />
      ))}
    </div>
  );
}

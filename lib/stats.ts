import { useEffect, useState } from "react";
import { supabase } from "./supabase";
import { addDays, todayStr } from "./dates";
import { Stats, GOAL, newStats, normalize, settle, rolloverToday, countDay } from "./streak";

let cache: Stats | null = null;
let uid: string | null = null;
let chain: Promise<void> = Promise.resolve();
const listeners = new Set<() => void>();

/** Bumped on every local change. `savedVer` is the newest version known to be in the database. */
let ver = 0;
let savedVer = 0;
/** Bumped on every initStats() call so that an older, slower call can't overwrite a newer one. */
let initSeq = 0;

function emit() {
  listeners.forEach((l) => l());
}

// Cards answered while logged out are kept in this browser and credited
// to the account the next time you log in.
const ANON_KEY = "flashdeck_anon_progress_v1";
type Anon = { date: string; count: number; days: string[] };

function readAnon(): Anon | null {
  try {
    const raw = localStorage.getItem(ANON_KEY);
    if (!raw) return null;
    const a = JSON.parse(raw);
    return { date: a.date ?? "", count: Number(a.count) || 0, days: Array.isArray(a.days) ? a.days : [] };
  } catch {
    return null;
  }
}
function writeAnon(a: Anon | null) {
  try {
    if (a) localStorage.setItem(ANON_KEY, JSON.stringify(a));
    else localStorage.removeItem(ANON_KEY);
  } catch {}
}
function recordAnon(n: number, today: string) {
  const a = readAnon() ?? { date: today, count: 0, days: [] };
  if (a.date !== today) {
    a.date = today;
    a.count = 0;
  }
  a.count += n;
  if (a.count >= GOAL && !a.days.includes(today)) a.days = [...a.days, today].slice(-60);
  writeAnon(a);
}

function saveRow(id: string, s: Stats) {
  return supabase.from("user_stats").upsert(
    {
      user_id: id,
      lives: s.lives,
      streak: s.streak,
      run: s.run,
      total_days: s.total_days,
      last_active_date: s.last_active_date,
      settled_through: s.settled_through,
      cards_today: s.cards_today,
      cards_today_date: s.cards_today_date,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id" }
  );
}

function persist() {
  if (!cache || !uid) return;
  const s = cache;
  const id = uid;
  const v = ++ver;
  chain = chain
    .then(async () => {
      const { error } = await saveRow(id, s);
      if (error) console.error("stats save failed:", error.message);
      else savedVer = Math.max(savedVer, v);
    })
    .catch((e) => console.error("stats save failed:", e));
}

/** Wait until every pending save has reached the database. Call this before logging out. */
export async function flushStats(): Promise<void> {
  await chain;
  if (cache && uid && savedVer < ver) {
    persist(); // a save failed earlier: retry once with the newest data
    await chain;
  }
}

/** Load (or create) the stats row, settle missed days, and publish to the UI. */
export async function initStats(): Promise<void> {
  const seq = ++initSeq;
  await chain;
  const { data } = await supabase.auth.getSession();
  if (seq !== initSeq) return;
  const user = data.session?.user;
  if (!user) {
    cache = null;
    uid = null;
    emit();
    return;
  }
  if (uid !== user.id) {
    cache = null;
    ver = 0;
    savedVer = 0;
  }
  uid = user.id;

  // Local data that never reached the database must win over whatever the database holds.
  if (cache && savedVer < ver) {
    persist();
    await chain;
    if (seq !== initSeq) return;
    if (savedVer < ver) return; // still offline: keep local data, try again later
  }

  const today = todayStr();
  const yesterday = addDays(today, -1);
  const verBefore = ver;
  const { data: row, error } = await supabase.from("user_stats").select("*").eq("user_id", uid).maybeSingle();
  if (seq !== initSeq) return;
  if (ver !== verBefore) return; // user answered cards while loading: local data is newer
  if (error) {
    // Never treat a failed read as "no row": that would overwrite the real streak with a fresh one.
    console.error("stats load failed:", error.message);
    return;
  }

  const stored: Stats | null = row ? normalize(row) : null;
  let s: Stats = stored ?? newStats(yesterday);

  // 1) days studied while logged out (must happen BEFORE missed days are settled)
  const anon = readAnon();
  if (anon) {
    for (const d of [...anon.days].sort()) {
      if (d < today && d > s.settled_through) s = countDay(s, d);
    }
  }
  // 2) finalise missed days
  s = rolloverToday(settle(s, yesterday), today);
  // 3) today's cards answered while logged out
  if (anon && anon.date === today && anon.count > 0) {
    s = { ...s, cards_today: s.cards_today + anon.count };
    if (s.cards_today >= GOAL) s = countDay(s, today);
  }

  cache = s;
  emit();
  if (!stored || JSON.stringify(stored) !== JSON.stringify(s)) persist();
  else savedVer = ver;
  if (anon) writeAnon(null);
}

/** Call whenever the user answers `n` cards. */
export function recordCards(n = 1) {
  const today = todayStr();
  if (!cache || !uid) {
    recordAnon(n, today);
    return;
  }
  let s = rolloverToday(settle(cache, addDays(today, -1)), today);
  s = { ...s, cards_today: s.cards_today + n };
  if (s.cards_today >= GOAL) s = countDay(s, today);
  cache = s;
  emit();
  persist();
}

export function useStats(): Stats | null {
  const [s, setS] = useState<Stats | null>(cache);
  useEffect(() => {
    const f = () => setS(cache ? { ...cache } : null);
    listeners.add(f);
    f();
    return () => {
      listeners.delete(f);
    };
  }, []);
  return s;
}
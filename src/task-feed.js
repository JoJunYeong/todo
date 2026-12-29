import { collection, documentId, or, query, where } from "firebase/firestore";
import { addDays, expandWeek } from "./domain.js";

// The base stays attached across week navigation. Done, dated, ordinary history
// is only needed for the selected week, all-tasks view and full-text search.
export function taskBase(tasks) {
  return query(tasks, or(
    where("done", "==", false),
    where("date", "==", null),
    where("deleted", "==", true),
    where("freq", "in", [1, 2, 3, 4, 5, 6, 7]),
    where("isBase", "==", true),
    where("isBaseDeleted", "==", true),
  ));
}

export function taskFeed(db, uid, listen, next, error) {
  const tasks = collection(db, "users", uid, "tasks");
  const sources = new Map();
  let scope, stopped = false, timer;

  function remove(key) {
    const source = sources.get(key);
    sources.delete(key);
    source?.stop?.();
  }

  function attach(key, target) {
    if (sources.has(key)) return;
    const source = {};
    sources.set(key, source);
    source.stop = listen(target, (snapshot) => {
      if (stopped || sources.get(key) !== source) return;
      source.snapshot = snapshot;
      source.rows = new Map(snapshot.docs.map(d => [d.id, { ...d.data(), id: d.id }]));
      // Multiple overlapping queries can deliver the same write in one tick.
      clearTimeout(timer);
      timer = setTimeout(publish, 0);
    }, (cause) => {
      if (stopped || sources.get(key) !== source) return;
      source.snapshot = null;
      error(cause);
    });
  }

  function publish() {
    if (stopped) return;
    const base = sources.get("base")?.rows;
    if (scope !== "all" && base) {
      // A completed exception can have freq=0 and be moved out of the week.
      // Look up its original occurrence ID so it won't reappear as virtual.
      const ids = expandWeek([...base.values()], scope)
        .filter(t => t.freq && !t.recurringTodoId || t.virtual)
        .map(t => t.virtual ? t.id : t.id + "_" + t.date.replaceAll("-", ""))
        .filter(id => !base.has(id)).sort();
      const wanted = new Set();
      for (let i = 0; i < ids.length; i += 30) {
        const chunk = ids.slice(i, i + 30);
        const key = "override:" + JSON.stringify(chunk);
        wanted.add(key);
        if (!sources.has(key)) attach(key, query(tasks, where(documentId(), "in", chunk)));
      }
      for (const key of sources.keys())
        if (key.startsWith("override:") && !wanted.has(key)) remove(key);
    }
    const all = [...sources.values()];
    if (!all.length || all.some(s => !s.snapshot)) return;
    const rows = new Map();
    for (const source of all)
      for (const [id, item] of source.rows) rows.set(id, item);
    next([...rows.values()], {
      scope,
      cached: all.some(s => s.snapshot.metadata.fromCache),
      pending: all.some(s => s.snapshot.metadata.hasPendingWrites),
    });
  }

  return {
    select(start) {
      if (stopped || scope === start || scope === "all") return;
      scope = start;
      // After requesting history, keep a single listener for this session.
      // Repeated searches and week switches never re-download the archive.
      if (scope === "all") {
        for (const key of sources.keys()) remove(key);
        attach("all", tasks);
      } else {
        if (!sources.has("base")) attach("base", taskBase(tasks));
        remove("week");
        const dates = Array.from({ length: 7 }, (_, i) => addDays(start, i));
        attach("week", query(tasks, where("date", "in", dates)));
      }
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      for (const key of sources.keys()) remove(key);
    },
  };
}

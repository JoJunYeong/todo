import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { initializeApp, deleteApp } from "firebase/app";
import { getAuth, connectAuthEmulator, createUserWithEmailAndPassword, signInWithEmailAndPassword, deleteUser } from "firebase/auth";
import { getFirestore, connectFirestoreEmulator, doc, setDoc, updateDoc, getDocFromServer, onSnapshot, writeBatch } from "firebase/firestore";
import { watchWithSync } from "../src/cloud-sync.js";
import { taskFeed } from "../src/task-feed.js";
import { expandWeek } from "../src/domain.js";
import { createOccurrence, updateUnchangedFields } from "../src/task-write.js";
import { editableTask, withBacklog } from "../src/task-sync.js";
import { getSeriesDocuments } from "../src/series-documents.js";

if (process.env.FIRESTORE_EMULATOR_HOST !== "127.0.0.1:18871" || process.env.FIREBASE_AUTH_EMULATOR_HOST !== "127.0.0.1:19099")
  throw Error("Start the dedicated local Daynote Auth and Firestore emulators.");

test("independent sign-ins with the same credentials keep both sessions and synchronize both ways", { timeout: 30000 }, async () => {
  const nonce = randomBytes(6).toString("hex"), username = `sync_${nonce}`;
  const email = `${username}@users.daynote.invalid`, password = randomBytes(16).toString("hex");
  const apps = ["first", "second"].map((name) => initializeApp({ apiKey: "demo-daynote", projectId: "demo-daynote-ein6xs" }, `${name}-${nonce}`));
  const clients = apps.map((app) => {
    const auth = getAuth(app), db = getFirestore(app);
    connectAuthEmulator(auth, "http://127.0.0.1:19099", { disableWarnings: true });
    connectFirestoreEmulator(db, "127.0.0.1", 18871);
    return { auth, db };
  });
  let stop, feed;
  try {
    const [first, second] = clients;
    const { user } = await createUserWithEmailAndPassword(first.auth, email, password);
    await setDoc(doc(first.db, "users", user.uid), { username, displayName: "Sync test", active: true, settings: {} });
    await signInWithEmailAndPassword(second.auth, email, password);
    assert.equal(first.auth.currentUser.uid, second.auth.currentUser.uid);
    await first.auth.currentUser.getIdToken(true);
    const path = ["users", user.uid, "tasks", "one"];
    let attachments = 0;
    const received = new Promise((resolve, reject) => {
      stop = watchWithSync((next, error) => { attachments++; return onSnapshot(doc(second.db, ...path), next, error); }, (snapshot) => {
        if (snapshot.data()?.text === "First device") resolve();
      }, reject);
    });
    await setDoc(doc(first.db, ...path), { id: "one", text: "First device", done: false, calendarId: "personal" });
    await received;
    assert.equal(attachments, 1);
    await updateDoc(doc(second.db, ...path), { note: "Second device" });
    const latest = (await getDocFromServer(doc(first.db, ...path))).data();
    assert.equal(latest.text, "First device");
    assert.equal(latest.note, "Second device");
    assert.equal(first.auth.currentUser.uid, user.uid);
    assert.equal(second.auth.currentUser.uid, user.uid);
    const base = ["users", user.uid, "tasks"];
    await Promise.all([
      setDoc(doc(first.db, ...base, "series"), { id: "series", text: "Series", done: false, calendarId: "personal", freq: 1 }),
      setDoc(doc(first.db, ...base, "exception"), { id: "exception", text: "Series", done: false, calendarId: "personal", recurringTodoId: "series" }),
      setDoc(doc(first.db, ...base, "unrelated"), { id: "unrelated", text: "Keep me", done: false, calendarId: "personal", recurringTodoId: "other" }),
    ]);
    const linked = await getSeriesDocuments(first.db, user.uid, "series");
    assert.deepEqual(linked.map(item => item.id).sort(), ["exception", "series"]);
    const batch = writeBatch(first.db);
    for (const item of linked) batch.update(item.ref, { text: "Updated" });
    await batch.commit();
    assert.equal((await getDocFromServer(doc(second.db, ...base, "exception"))).data().text, "Updated");
    assert.equal((await getDocFromServer(doc(second.db, ...base, "unrelated"))).data().text, "Keep me");
    const stale = editableTask(latest);
    await updateDoc(doc(first.db, ...path), { note: "AI note" });
    const secondRef = doc(second.db, ...path);
    await assert.rejects(updateUnchangedFields(secondRef, stale, { note: "lost update" }), /먼저 변경/);
    await updateUnchangedFields(secondRef, stale, { text: "New title" });
    const merged = (await getDocFromServer(secondRef)).data();
    assert.equal(merged.text, "New title");
    assert.equal(merged.note, "AI note");
    await updateDoc(doc(first.db, ...path), { deleted: true });
    await assert.rejects(updateUnchangedFields(secondRef, editableTask(merged), { done: true }), /먼저 변경/);

    const records = {
      master: { date: "2026-12-28", freq: 1 },
      master_20261229: { date: "2027-01-10", recurringTodoId: "master" },
      past: { date: "2025-11-01" },
      undated: { date: null },
      archived: { date: "2025-12-24", deleted: true },
      open: { date: "2023-01-01", done: false },
      current: { date: "2026-12-30" },
    };
    const seed = writeBatch(first.db);
    for (const [id, data] of Object.entries(records)) {
      seed.set(doc(first.db, ...base, id), {id, text: id, done: true, calendarId: "personal", freq: 0, ...data});
    }
    await seed.commit();
    const exception = doc(second.db, ...base, "master_20261229");
    await assert.rejects(createOccurrence(exception, { ...merged, id: exception.id }), /먼저 변경/);
    assert.equal((await getDocFromServer(exception)).data().date, "2027-01-10");
    let expect, attached = 0;
    const until = predicate => new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error("missing snapshot " + predicate)), 6000);
      expect = { predicate, resolve: rows => { clearTimeout(timeout); resolve(rows); }, reject };
    });
    feed = taskFeed(second.db, user.uid, (target, next, error) => {
      attached++;
      return onSnapshot(target, {includeMetadataChanges: true}, next, error);
    }, (rows, meta) => {
      if (!meta.cached && !meta.pending && expect?.predicate(rows, meta)) expect.resolve(rows);
    }, e => expect.reject(e));
    const start = "2026-12-28";
    const ready = until((rows, meta) => meta.scope === start);
    feed.select(start);
    const week = await ready;
    const ids = week.map(t => t.id);
    assert.equal(ids.length, new Set(ids).size);
    assert.equal(ids.includes("past"), false);
    for (const id of ["archived", "undated", "open", "current", "master", "master_20261229"])
      assert.ok(ids.includes(id), id);
    assert.equal(expandWeek(week, start).some(t => t.id === "master_20261229"), false);
    assert.ok(expandWeek(week, start).some(t => t.id === "master_20261230" && t.virtual));
    const note = week.find(t => t.id === "undated");
    assert.equal(withBacklog(note, [{id: "personal", lists: [{id: "inbox"}]}]).listId, "inbox");
    assert.equal(note.listId, undefined);
    const changed = until(rows => rows.some(t => t.id === "past" && !t.done));
    await updateDoc(doc(first.db, ...base, "past"), { done: false });
    await changed;
    const removed = until(rows => !rows.some(t => t.id === "past"));
    await updateDoc(doc(first.db, ...base, "past"), { done: true });
    await removed;
    const switched = until((rows, meta) => meta.scope === "2025-10-27");
    feed.select("2025-10-27");
    assert.ok((await switched).some(t => t.id === "past"));
    const all = until((rows, meta) => meta.scope === "all");
    feed.select("all");
    assert.ok((await all).some(t => t.id === "current"));
    const before = attached;
    feed.select(start);
    feed.select("all");
    assert.equal(attached, before);
  } finally {
    feed?.stop();
    stop?.();
    if (clients[0].auth.currentUser) await deleteUser(clients[0].auth.currentUser);
    await Promise.all(apps.map(deleteApp));
  }
});

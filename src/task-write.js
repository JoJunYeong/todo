import { runTransaction } from "firebase/firestore";
import { conflictingTaskFields, editableTask, withBacklog } from "./task-sync.js";

function conflict() {
  throw Error("다른 기기나 AI가 같은 내용을 먼저 변경했어요. 입력한 글은 유지됩니다. 최신 내용을 확인해 주세요.");
}

// The snapshot on screen can lag a parallel API save. Read and compare again
// inside the transaction. An unrelated change must not block a field patch.
export function updateUnchangedFields(ref, baseline, patch, calendars = []) {
  return runTransaction(ref.firestore, async tx => {
    const snapshot = await tx.get(ref);
    const latest = snapshot.data();
    if (!latest || latest.deleted || latest.isBaseDeleted) conflict();
    const current = editableTask(withBacklog(latest, calendars));
    const fields = Object.fromEntries(Object.entries(patch).filter(([k]) => k in current));
    if (conflictingTaskFields(baseline, current, fields).length) conflict();
    tx.update(ref, patch);
  });
}

export function createOccurrence(ref, value) {
  return runTransaction(ref.firestore, async tx => {
    if ((await tx.get(ref)).exists()) conflict();
    tx.set(ref, value);
  });
}

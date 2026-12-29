import { getDocFromServer, runTransaction } from "firebase/firestore";

export async function extendConnection(ref, expected, now = Date.now) {
  const expiresAt = now() + 365 * 86400000;
  await runTransaction(ref.firestore, async tx => {
    const current = (await tx.get(ref)).data();
    if (!current || current.revoked !== false || current.expiresAt <= now() ||
        current.expiresAt - now() > 30 * 86400000 ||
        current.expiresAt !== expected.expiresAt || current.createdAt !== expected.createdAt ||
        current.name !== expected.name || JSON.stringify(current.scopes) !== JSON.stringify(expected.scopes))
      throw Error("연결 상태가 바뀌었거나 만료됐어요. 목록을 다시 확인해 주세요.");
    tx.update(ref, { expiresAt });
  });
  const saved = (await getDocFromServer(ref)).data();
  if (saved?.expiresAt !== expiresAt || saved.revoked)
    throw Error("연장 결과를 확인하지 못했어요. 연결 목록을 다시 확인해 주세요.");
}

import { initializeApp } from "firebase/app";
import {
  initializeAuth,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  updateProfile,
  signOut,
  browserLocalPersistence,
  indexedDBLocalPersistence,
  browserSessionPersistence,
  updatePassword,
  EmailAuthProvider,
  reauthenticateWithCredential,
  connectAuthEmulator,
} from "firebase/auth";
import config from "./firebase-config.json";
import { authEmail } from "./domain.js";

export const app = initializeApp(
  import.meta.env.VITE_FIREBASE_EMULATORS === "true"
    ? { ...config, projectId: "demo-daynote-ein6xs" }
    : config,
);
// Bind the storage listener to the persistence we actually use. Switching
// from IndexedDB after startup can strand a signed-in peer on the old store.
export const auth = initializeAuth(app, {
  persistence: [browserLocalPersistence, indexedDBLocalPersistence, browserSessionPersistence],
});
if (import.meta.env.VITE_FIREBASE_EMULATORS === "true")
  connectAuthEmulator(auth, "http://127.0.0.1:19099", {
    disableWarnings: true,
  });
export const watchAuth = (fn) => onAuthStateChanged(auth, fn);
export async function login(username, password) {
  return signInWithEmailAndPassword(auth, authEmail(username), password);
}
export async function register(username, password, displayName) {
  if (password.length < 8) throw Error("비밀번호는 8자 이상 입력해 주세요.");
  const { user } = await createUserWithEmailAndPassword(
    auth,
    authEmail(username),
    password,
  );
  await updateProfile(user, {
    displayName: displayName.trim() || username.trim(),
  });
  const store = await import("./store.js");
  await store.ensureProfile(user);
  await store.updateUser(user.uid, {
    displayName: displayName.trim() || username.trim(),
  });
  return user;
}
export const logout = () => signOut(auth);
export async function changePassword(current, next) {
  if (next.length < 8) throw Error("새 비밀번호는 8자 이상 입력해 주세요.");
  const user = auth.currentUser;
  if (!user) throw Error("다시 로그인해 주세요.");
  await reauthenticateWithCredential(
    user,
    EmailAuthProvider.credential(user.email, current),
  );
  await updatePassword(user, next);
}
export function authMessage(error) {
  const code = error?.code || "";
  return (
    {
      "auth/invalid-credential": "아이디 또는 비밀번호를 확인해 주세요.",
      "auth/user-not-found": "아이디 또는 비밀번호를 확인해 주세요.",
      "auth/wrong-password": "아이디 또는 비밀번호를 확인해 주세요.",
      "auth/email-already-in-use": "이미 사용 중인 아이디입니다.",
      "auth/too-many-requests": "요청이 많습니다. 잠시 후 다시 시도해 주세요.",
      "auth/network-request-failed": "인터넷 연결을 확인해 주세요.",
      "auth/weak-password": "더 긴 비밀번호를 사용해 주세요.",
      "resource-exhausted": "Firebase 요청 한도에 도달했어요. 반복해서 새로고침하지 말고 잠시 후 저장 상태를 확인해 주세요.",
      "unavailable": "서버에 연결할 수 없어요. 연결이 돌아오면 저장 상태를 다시 확인해 주세요.",
      "unauthenticated": "로그인 상태를 확인하고 있어요. 잠시 후 다시 시도해 주세요.",
      "permission-denied":
        "계정 권한을 확인하지 못했어요. 잠시 후 자동으로 다시 연결합니다.",
    }[code] ||
    error?.message ||
    "잠시 후 다시 시도해 주세요."
  );
}

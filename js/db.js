// Accès à Firebase : connexion Google et base Firestore.
// Toutes les données sont rangées sous users/{uid}/... : chaque compte ne voit que les siennes.
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import {
  getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  collection, doc, getDoc, addDoc, updateDoc, deleteDoc, onSnapshot, writeBatch,
  Timestamp, serverTimestamp, deleteField,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';

export { Timestamp, serverTimestamp, deleteField };

let auth;
let db;
let uid = null;

export function initFirebase(config) {
  const app = initializeApp(config);
  auth = getAuth(app);
  // Cache local persistant : l'application fonctionne hors ligne et synchronise au retour du réseau.
  db = initializeFirestore(app, {
    localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
  });
}

export const onUser = cb => onAuthStateChanged(auth, cb);
export const login = () => signInWithPopup(auth, new GoogleAuthProvider());
export const logout = () => signOut(auth);
export const setUid = id => { uid = id; };

const col = name => collection(db, 'users', uid, name);

// Données de départ, créées à la première connexion.
const SEED_CATEGORIES = [
  { id: 'consultation', name: 'Consultation', order: 1 },
  { id: 'chirurgie', name: 'Chirurgie', order: 2 },
  { id: 'preop', name: 'Préparation pré-opératoire', order: 3 },
];
const SEED_ACTS = [
  { name: 'Castration chat', categoryId: 'chirurgie' },
  { name: 'Ovariectomie chatte', categoryId: 'chirurgie' },
  { name: 'Castration chien', categoryId: 'chirurgie' },
  { name: 'Ovariectomie chienne', categoryId: 'chirurgie' },
  { name: 'Consultation vaccinale annuelle', categoryId: 'consultation' },
  { name: 'Consultation de dermatologie', categoryId: 'consultation' },
];

export async function seedIfNeeded() {
  const userRef = doc(db, 'users', uid);
  const snap = await getDoc(userRef);
  if (snap.exists() && snap.data().seeded) return;
  const batch = writeBatch(db);
  for (const c of SEED_CATEGORIES) {
    batch.set(doc(col('categories'), c.id), { name: c.name, order: c.order });
  }
  for (const a of SEED_ACTS) {
    batch.set(doc(col('acts')), { ...a, targetMin: null, archived: false });
  }
  batch.set(userRef, { seeded: true, createdAt: serverTimestamp() }, { merge: true });
  // Pas d'await : hors ligne, l'écriture est appliquée localement puis envoyée plus tard.
  batch.commit().catch(reportError);
}

// Écoute une collection en temps réel.
export function subscribe(name, cb, onError) {
  return onSnapshot(
    col(name),
    snap => cb(snap.docs.map(d => ({ id: d.id, ...d.data() }))),
    onError,
  );
}

// Les écritures ne sont pas attendues : hors ligne, la promesse ne se résout qu'au retour du réseau,
// mais la modification est visible immédiatement grâce au cache local.
let reportError = e => console.error(e);
export const setErrorHandler = fn => { reportError = fn; };

export const addItem = (name, data) => { addDoc(col(name), data).catch(reportError); };
export const updateItem = (name, id, data) => { updateDoc(doc(col(name), id), data).catch(reportError); };
export const deleteItem = (name, id) => { deleteDoc(doc(col(name), id)).catch(reportError); };

// Plusieurs écritures appliquées ensemble (tout ou rien) : ops = [{ type: 'update'|'delete', name, id, data }].
// Par paquets de 400 (Firestore limite un lot à 500 opérations).
export function batchWrite(ops) {
  for (let i = 0; i < ops.length; i += 400) {
    const batch = writeBatch(db);
    for (const op of ops.slice(i, i + 400)) {
      const ref = doc(col(op.name), op.id);
      if (op.type === 'delete') batch.delete(ref); else batch.update(ref, op.data);
    }
    batch.commit().catch(reportError);
  }
}

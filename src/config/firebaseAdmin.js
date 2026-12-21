import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";

let firebaseAuth = null;

function getFirebaseAdminAuth() {
  if (firebaseAuth) return firebaseAuth;

  const encoded = process.env.FIREBASE_SERVICE_ACCOUNT_BASE64;

  if (!encoded) {
    throw new Error("Firebase Admin credentials are not configured.");
  }

  const serviceAccount = JSON.parse(
    Buffer.from(encoded, "base64").toString("utf8")
  );

  const existingApp = getApps().find(
    (app) => app.name === "blinkmeet-admin"
  );

  const app =
    existingApp ||
    initializeApp(
      {
        credential: cert(serviceAccount),
      },
      "blinkmeet-admin"
    );

  firebaseAuth = getAuth(app);

  return firebaseAuth;
}

export async function verifyFirebaseIdToken(token) {
  return getFirebaseAdminAuth().verifyIdToken(token, true);
}
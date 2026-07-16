const admin = require('firebase-admin');
const fs = require('fs');
const path = require('path');

function resolveCredentialPath(rawPath) {
  if (typeof rawPath !== 'string') {
    return '';
  }

  const trimmed = rawPath.trim();

  if (!trimmed) {
    return '';
  }

  if (path.isAbsolute(trimmed)) {
    return trimmed;
  }

  return path.resolve(__dirname, '../../', trimmed);
}

function getGoogleApplicationCredentialsPath() {
  const resolved = resolveCredentialPath(process.env.GOOGLE_APPLICATION_CREDENTIALS);

  if (!resolved) {
    return '';
  }

  if (process.env.GOOGLE_APPLICATION_CREDENTIALS !== resolved) {
    process.env.GOOGLE_APPLICATION_CREDENTIALS = resolved;
  }

  return resolved;
}

function buildCredential() {
  const base64 = process.env.FIREBASE_ADMIN_CREDENTIALS_BASE64;
  if (base64) {
    const raw = Buffer.from(base64, 'base64').toString('utf8');
    return admin.credential.cert(JSON.parse(raw));
  }

  const json = process.env.FIREBASE_ADMIN_CREDENTIALS_JSON;
  if (json) {
    return admin.credential.cert(JSON.parse(json));
  }

  const credentialPath = getGoogleApplicationCredentialsPath();
  if (credentialPath) {
    if (!fs.existsSync(credentialPath)) {
      throw new Error(`Firebase admin credential file not found at ${credentialPath}`);
    }
    return admin.credential.applicationDefault();
  }

  throw new Error(
    'Firebase admin credentials are not configured. Set FIREBASE_ADMIN_CREDENTIALS_BASE64, FIREBASE_ADMIN_CREDENTIALS_JSON, or GOOGLE_APPLICATION_CREDENTIALS.',
  );
}

function initializeFirebaseAdmin() {
  if (admin.apps.length > 0) {
    return admin;
  }

  const credential = buildCredential();
  const options = { credential };

  if (process.env.FIREBASE_DATABASE_URL) {
    options.databaseURL = process.env.FIREBASE_DATABASE_URL;
  }

  admin.initializeApp(options);
  return admin;
}

function getFirebaseAdmin() {
  return initializeFirebaseAdmin();
}

module.exports = {
  getFirebaseAdmin,
};

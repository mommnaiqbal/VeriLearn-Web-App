const { getFirebaseAdmin } = require('../services/firebaseAdmin');

async function createFirebaseCustomToken(req, res) {
  try {
    const admin = getFirebaseAdmin();
    const uid = req.user._id.toString();
    const roles = Array.isArray(req.user.roles) ? req.user.roles : [];

    const customClaims = {
      profession: req.user.profession || 'student',
      roles,
      isAdmin: Boolean(req.user.isAdmin),
    };

    const token = await admin.auth().createCustomToken(uid, customClaims);

    return res.status(200).json({ token, uid });
  } catch (error) {
    console.error('[Firebase] Failed to create custom token:', error);
    return res.status(500).json({ message: error.message || 'Failed to create Firebase token.' });
  }
}

module.exports = {
  createFirebaseCustomToken,
};

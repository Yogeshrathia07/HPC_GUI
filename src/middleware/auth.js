'use strict';

const db = require('../db/init');

function getFirstUser() {
  return db.prepare('SELECT * FROM users ORDER BY id LIMIT 1').get() || null;
}

function requireAuth(req, res, next) {
  const user = getFirstUser();
  if (!user) return res.status(503).json({ error: 'No user configured in database.' });
  req.user = user;
  next();
}

function softAuth(req, res, next) {
  req.user = getFirstUser();
  next();
}

function requirePage(req, res, next) {
  req.user = getFirstUser();
  if (!req.user) return res.status(503).send('<pre>No user configured. Add a user to the database.</pre>');
  next();
}

module.exports = { requireAuth, softAuth, requirePage };

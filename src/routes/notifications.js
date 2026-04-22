'use strict';

const express = require('express');
const db = require('../db/init');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

/**
 * GET /api/notifications?limit=&unread=1
 */
router.get('/', requireAuth, (req, res) => {
  const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
  const unreadOnly = req.query.unread === '1';

  let q = 'SELECT * FROM notifications WHERE user_id = ?';
  const params = [req.user.id];
  if (unreadOnly) q += ' AND is_read = 0';
  q += ' ORDER BY id DESC LIMIT ?';
  params.push(limit);

  const rows = db.prepare(q).all(...params);
  const unreadCount = db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND is_read = 0')
                        .get(req.user.id).n;

  res.json({ notifications: rows, unread: unreadCount });
});

/**
 * PUT /api/notifications/read  — mark all as read
 */
router.put('/read', requireAuth, (req, res) => {
  db.prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ?').run(req.user.id);
  res.json({ ok: true });
});

/**
 * PUT /api/notifications/:id/read  — mark one as read
 */
router.put('/:id/read', requireAuth, (req, res) => {
  db.prepare('UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?')
    .run(req.params.id, req.user.id);
  res.json({ ok: true });
});

module.exports = router;

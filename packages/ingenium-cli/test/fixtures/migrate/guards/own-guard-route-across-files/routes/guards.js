const express = require('express')

function requireAuth(req, res, next) {
  if (req.headers.authorization !== 'Bearer secret') return res.status(401).json({ error: 'unauthorized' })
  next()
}

const router = express.Router()
router.get('/admin/:page', requireAuth)

module.exports = router

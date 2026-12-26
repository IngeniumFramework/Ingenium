const express = require('express')

const router = express.Router()
router.get('/admin/secrets', (req, res) => {
  res.json({ secrets: ['k1'] })
})

module.exports = router

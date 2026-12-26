const express = require('express')

const router = express.Router()

// The closing brace of this handler is missing on purpose.
router.get('/', (req, res) => {
  res.send('unreachable'

module.exports = router

const express = require('express')

// `strict` changes which requests match, and Ingenium has no such switch.
const router = express.Router({ strict: true })

router.get('/', (req, res) => {
  res.send('admin')
})

module.exports = router

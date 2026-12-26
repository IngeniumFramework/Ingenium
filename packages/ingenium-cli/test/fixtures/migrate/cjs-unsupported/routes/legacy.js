const express = require('express')

const router = express.Router()
// The rewritten code needs this name for the import it adds.
const ingenium = 'a name the migration needs'

router.get('/', (req, res) => {
  res.send(ingenium)
})

router.use((err, req, res, next) => {
  res.status(500).send('router-level error handler')
})

module.exports = router

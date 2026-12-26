const express = require('express')

const router = express.Router()

router.get('/', (req, res) => {
  res.json({ team: req.params.team })
})

router.get('/files/:name', (req, res) => {
  res.sendFile(req.params.name, { root: __dirname })
})

router.use(express.static(__dirname))

module.exports = router

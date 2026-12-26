const express = require('express')
const app = express()

function requireAuth(req, res, next) {
  if (req.headers.authorization !== 'Bearer secret') return res.status(401).json({ error: 'unauthorized' })
  next()
}

const api = express.Router()

app.use('/api', api)
app.get('/api/:section', requireAuth, (req, res) => {
  res.json({ section: req.params.section })
})

// Registered last in the file, and still the first to answer: the router is mounted before the route.
api.get('/special', (req, res) => {
  res.json({ special: true })
})

app.listen(process.env.PORT)

const express = require('express')
const app = express()

function requireAuth(req, res, next) {
  if (req.headers.authorization !== 'Bearer secret') return res.status(401).json({ error: 'unauthorized' })
  next()
}

const api = express.Router()

app.get('/api/:section', requireAuth, (req, res) => {
  res.json({ section: req.params.section })
})
app.use('/api', api)

// Added to the router after it was mounted: it still runs where the mount is, after the route above.
api.get('/special', (req, res) => {
  res.json({ special: true })
})

app.listen(process.env.PORT)

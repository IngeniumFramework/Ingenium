const express = require('express')
const app = express()

function requireAuth(req, res, next) {
  if (req.headers.authorization !== 'Bearer secret') return res.status(401).json({ error: 'unauthorized' })
  next()
}

app.use('/orgs/:org', requireAuth)

app.get('/orgs/:org/users', (req, res) => {
  res.json({ org: req.params.org })
})

app.listen(process.env.PORT)

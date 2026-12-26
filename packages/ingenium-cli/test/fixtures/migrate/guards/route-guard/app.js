const express = require('express')
const app = express()

function requireAuth(req, res, next) {
  if (req.headers.authorization !== 'Bearer secret') return res.status(401).json({ error: 'unauthorized' })
  next()
}

// guard every admin page, then the pages
app.get('/admin/:page', requireAuth)
app.get('/admin/secrets', (req, res) => {
  res.json({ secrets: ['k1', 'k2'] })
})

app.listen(process.env.PORT)

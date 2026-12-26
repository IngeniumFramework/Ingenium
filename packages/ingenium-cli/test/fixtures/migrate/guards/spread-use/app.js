const express = require('express')
const app = express()

function requireAuth(req, res, next) {
  if (req.headers.authorization !== 'Bearer user' && req.headers.authorization !== 'Bearer admin')
    return res.status(401).json({ error: 'unauthorized' })
  next()
}
function requireAdmin(req, res, next) {
  if (req.headers.authorization !== 'Bearer admin') return res.status(403).json({ error: 'forbidden' })
  next()
}
const guards = [requireAuth, requireAdmin]

app.use(...guards)

app.get('/admin/report', (req, res) => {
  res.json({ report: 'confidential' })
})

app.listen(process.env.PORT)

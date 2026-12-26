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
const adminOnly = [requireAuth, requireAdmin]

app.delete('/users/:id', ...adminOnly, (req, res) => {
  res.json({ deleted: req.params.id })
})

app.listen(process.env.PORT)

const express = require('express')
const app = express()

function requireAuth(req, res, next) {
  if (req.headers.authorization !== 'Bearer secret') return res.status(401).json({ error: 'unauthorized' })
  next()
}

function audit(req, res, next) {
  next()
}

app.get('/admin/users', [requireAuth, audit], (req, res) => {
  res.json({ users: ['alice'] })
})

app.listen(process.env.PORT)

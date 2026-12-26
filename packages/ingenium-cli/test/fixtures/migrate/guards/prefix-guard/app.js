const express = require('express')
const app = express()

function requireAuth(req, res, next) {
  if (req.headers.authorization !== 'Bearer secret') return res.status(401).json({ error: 'unauthorized' })
  next()
}

app.use('/admin', requireAuth)

app.get('/admin/users', (req, res) => {
  res.json({ users: ['alice', 'bob'] })
})
app.get('/admin/users/:id', (req, res) => {
  res.json({ user: req.params.id })
})

app.listen(process.env.PORT)

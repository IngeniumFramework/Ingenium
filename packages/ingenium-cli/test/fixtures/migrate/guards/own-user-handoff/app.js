const express = require('express')
const app = express()

app.use((req, res, next) => {
  req.user = req.headers.authorization === 'Bearer secret' ? { name: 'alice', admin: true } : undefined
  next()
})

function adminOnly(req, res, next) {
  if (!req.user || !req.user.admin) return res.status(403).json({ error: 'forbidden' })
  next()
}

app.get('/admin/users', adminOnly, (req, res) => {
  res.json({ users: ['alice'], by: req.user.name })
})

app.listen(process.env.PORT)

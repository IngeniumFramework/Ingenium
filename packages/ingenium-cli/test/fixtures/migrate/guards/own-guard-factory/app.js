const express = require('express')
const app = express()

function requireRole(role) {
  return function (req, res, next) {
    if (req.headers.authorization !== 'Bearer ' + role) return res.status(403).json({ error: 'forbidden' })
    next()
  }
}

app.get('/admin/users', requireRole('secret'), (req, res) => {
  res.json({ users: ['alice'] })
})

app.listen(process.env.PORT)

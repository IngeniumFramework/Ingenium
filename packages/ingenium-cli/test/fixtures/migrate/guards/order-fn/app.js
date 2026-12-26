const express = require('express')
const app = express()

function requireAuth(req, res, next) {
  if (req.headers.authorization !== 'Bearer secret') return res.status(401).json({ error: 'unauthorized' })
  next()
}

function registerRoutes() {
  app.get('/admin/users', (req, res) => {
    res.json({ users: ['alice', 'bob'], secret: 'top' })
  })
}

app.use(requireAuth)
registerRoutes()

app.listen(process.env.PORT)

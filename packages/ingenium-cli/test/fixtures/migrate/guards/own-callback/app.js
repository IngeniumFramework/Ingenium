const express = require('express')
const app = express()

function requireAuth(req, res, next) {
  if (req.headers.authorization !== 'Bearer secret') return res.status(401).json({ error: 'unauthorized' })
  next()
}

function whenReady(done) {
  setImmediate(done)
}

whenReady(() => {
  app.use(requireAuth)
  app.get('/admin/users', (req, res) => {
    res.json({ users: ['alice'] })
  })
  app.listen(process.env.PORT)
})

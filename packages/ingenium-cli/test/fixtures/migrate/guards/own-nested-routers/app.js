const express = require('express')
const app = express()

function requireAuth(req, res, next) {
  if (req.headers.authorization !== 'Bearer secret') return res.status(401).json({ error: 'unauthorized' })
  next()
}

const api = express.Router()
const admin = express.Router()
admin.get('/users', (req, res) => {
  res.json({ users: ['alice'] })
})
api.get('/status', (req, res) => {
  res.json({ ok: true })
})
api.use(requireAuth)
api.use('/admin', admin)

app.use('/api', api)

app.listen(process.env.PORT)

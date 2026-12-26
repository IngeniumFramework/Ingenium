const express = require('express')
const app = express()

function requireAuth(req, res, next) {
  if (req.headers.authorization !== 'Bearer secret') return res.status(401).json({ error: 'unauthorized' })
  next()
}

const admin = express.Router()
admin.get('/users', (req, res) => {
  res.json({ users: ['alice'] })
})

app.get('/health', (req, res) => {
  res.json({ ok: true })
})
app.use('/admin', requireAuth, admin)

app.use((req, res) => {
  res.status(404).json({ error: 'nothing here' })
})

app.listen(process.env.PORT)

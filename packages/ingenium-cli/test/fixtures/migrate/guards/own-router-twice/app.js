const express = require('express')
const app = express()

function requireAuth(req, res, next) {
  if (req.headers.authorization !== 'Bearer secret') return res.status(401).json({ error: 'unauthorized' })
  next()
}

const r = express.Router()
r.use(requireAuth)
r.get('/users', (req, res) => {
  res.json({ users: ['alice'] })
})

app.use('/admin', r)
app.use('/internal', r)

app.listen(process.env.PORT)

const express = require('express')
const app = express()

function requireAuth(req, res, next) {
  if (req.headers.authorization !== 'Bearer secret') return res.status(401).json({ error: 'unauthorized' })
  next()
}

const secure = express.Router()
secure.use(requireAuth)
secure.get('/users', (req, res) => {
  res.json({ users: ['alice'] })
})

app.get('/api/public', (req, res) => {
  res.json({ public: true })
})
app.use('/api', secure)

app.listen(process.env.PORT)

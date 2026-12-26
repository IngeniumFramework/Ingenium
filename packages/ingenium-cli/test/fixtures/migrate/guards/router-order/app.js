const express = require('express')
const app = express()
const priv = express.Router()
const pub = express.Router()

priv.use((req, res, next) => {
  if (req.headers.authorization !== 'Bearer secret') return res.status(401).json({ error: 'unauthorized' })
  next()
})
priv.get('/data', (req, res) => {
  res.json({ data: 'private' })
})
pub.get('/status', (req, res) => {
  res.json({ status: 'internal build 1234' })
})

app.use('/api', priv)
app.use('/api', pub)
app.get('/api/extra', (req, res) => {
  res.json({ extra: true })
})

app.listen(process.env.PORT)

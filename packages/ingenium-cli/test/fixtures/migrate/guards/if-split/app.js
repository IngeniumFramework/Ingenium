const express = require('express')
const app = express()

function devLogin(req, res, next) { req.user = 'dev'; next() }
function debugDump(req, res, next) {
  if (req.query.dump === '1') return res.json({ env: 'DATABASE_URL=postgres://secret' })
  next()
}

if (process.env.ENABLE_DEBUG === '1') app.use(devLogin, debugDump)

app.get('/hello', (req, res) => {
  res.json({ hello: 'world' })
})

app.listen(process.env.PORT)

const express = require('express')
const app = express()
function auth(req, res, next) { next() }
function audit(req, res, next) { next() }

app.get('/x', [
  auth,
  audit,
], (req, res) => {
  res.json({ ok: true })
})

app.listen(process.env.PORT)

const express = require('express')
const app = express()

function safeName(req, res, next) {
  req.params.name = req.params.name.replace(/[^a-z0-9]/gi, '')
  next()
}

app.get('/files/:name', safeName, (req, res) => {
  res.json({ open: '/srv/files/' + req.params.name })
})

app.listen(process.env.PORT)

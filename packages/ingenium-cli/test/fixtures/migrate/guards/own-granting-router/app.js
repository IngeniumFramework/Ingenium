const express = require('express')
const app = express()

function show(req, res) {
  res.json({ data: 'public', secret: req.internal ? 'k1' : undefined })
}

// Middleware that grants instead of refusing. It is meant for the routes of this router only.
const internal = express.Router()
internal.use((req, res, next) => {
  req.internal = true
  next()
})
internal.get('/full', show)

const open = express.Router()
open.get('/data', show)

app.use('/api', open)
app.use('/api', internal)

app.listen(process.env.PORT)

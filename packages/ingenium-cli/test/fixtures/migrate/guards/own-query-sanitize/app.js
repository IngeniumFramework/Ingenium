const express = require('express')
const app = express()

app.use((req, res, next) => {
  for (const key of Object.keys(req.query)) {
    if (key.startsWith('$')) delete req.query[key]
  }
  next()
})

app.get('/find', (req, res) => {
  res.json({ filter: req.query })
})

app.listen(process.env.PORT)

const express = require('express')
const app = express()

app.use(express.json())
app.use((req, res, next) => {
  req.body = { name: String((req.body || {}).name || '') }
  next()
})

app.post('/users', (req, res) => {
  res.status(201).json({ saved: req.body })
})

app.listen(process.env.PORT)

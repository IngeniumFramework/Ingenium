const express = require('express')
const app = express()

app.use((req, res, next) => {
  if (req.method !== 'GET' && req.headers.authorization !== 'Bearer secret') {
    return res.status(401).json({ error: 'unauthorized' })
  }
  next()
})

app.get('/things', (req, res) => {
  res.json({ things: [1] })
})
app.post('/things', (req, res) => {
  res.status(201).json({ created: true })
})
app.delete('/things/:id', (req, res) => {
  res.json({ deleted: req.params.id })
})

app.listen(process.env.PORT)

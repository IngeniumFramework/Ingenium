const express = require('express')
const app = express()

app.get('/files/:name', (req, res) => {
  const name = req.params.name
  if (name.includes('..') || name.includes('/') || name.includes('\\') || name.includes('\0')) {
    return res.status(400).json({ error: 'bad name' })
  }
  res.json({ file: name })
})

app.listen(process.env.PORT)

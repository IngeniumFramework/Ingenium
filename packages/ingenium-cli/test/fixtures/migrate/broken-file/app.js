const express = require('express')

const broken = require('./routes/broken')

const app = express()

app.get('/', (req, res) => {
  res.send('fine')
})

app.use('/broken', broken)

app.listen(process.env.PORT || 3000)

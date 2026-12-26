// An app of its own, in the same folder as one that cannot be converted.
const express = require('express')

const app = express()

app.get('/health', (req, res) => {
  res.send('ok')
})

app.listen(process.env.HEALTH_PORT || 3001)

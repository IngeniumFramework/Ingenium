const express = require('express')
const app = express()

app.use((req, res, next) => {
  const send = res.json
  res.json = function (body) {
    const { password, ...rest } = body
    return send.call(this, rest)
  }
  next()
})

app.get('/me', (req, res) => {
  res.json({ name: 'alice', password: 'hunter2' })
})

app.listen(process.env.PORT)

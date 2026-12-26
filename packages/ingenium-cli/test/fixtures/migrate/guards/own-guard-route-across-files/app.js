const express = require('express')
const app = express()

app.use(require('./routes/guards'))
app.use(require('./routes/pages'))

app.listen(process.env.PORT)

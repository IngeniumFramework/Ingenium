const app = require('./server')
require('./auth')

app.get('/admin/users', (req, res) => {
  res.json({ users: ['alice'] })
})

app.listen(process.env.PORT)

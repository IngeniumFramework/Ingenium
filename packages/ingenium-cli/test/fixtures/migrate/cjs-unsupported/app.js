// Everything here is something `ingenium migrate` must report and not touch.
// This app is only read by the tests, never started.
const http = require('http')
const express = require('express')
const methodOverride = require('method-override')

const members = require('./routes/members')

const app = express()

// Mounted first: a router with middleware of its own, mounted after routes that
// share its path, would keep the whole app Express.
app.use('/members/:team', members)

app.set('view engine', 'pug')
app.set('trust proxy', 1)
app.enable('strict routing')
app.locals.title = 'Fixture'

app.param('id', (req, res, next, id) => {
  req.item = { id }
  next()
})

app.use(methodOverride('_method'))

app.use((err, req, res, next) => {
  res.status(500).send('too early to catch anything')
})

app.all('/api/everything', (req, res, next) => {
  res.set('X-Api', '1')
  next()
})

app.get('/public', (req, res) => {
  res.send('anyone')
})

app.use((req, res, next) => {
  if (!req.headers.authorization) return res.sendStatus(401)
  next()
})

app.get('/private', (req, res) => {
  res.render('private', { title: req.app.locals.title })
})

app.get('/users/:id', (req, res) => {
  res.json({ id: req.params.id })
})

app.get('/users/:userId/orders', (req, res) => {
  res.json({ user: req.params.userId })
})


const server = http.createServer(app)
server.listen(app.get('port') || 3000)

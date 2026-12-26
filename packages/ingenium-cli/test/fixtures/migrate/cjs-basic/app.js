'use strict'

const path = require('path')
const express = require('express')
const cookieParser = require('cookie-parser')

const usersRouter = require('./routes/users')
const { requestId, requireToken } = require('./middleware')

const app = express()

app.disable('x-powered-by')

app.use(requestId)
app.use(express.json())
app.use(express.urlencoded({ extended: false }))
app.use(cookieParser())
app.use('/assets', express.static(path.join(__dirname, 'public')))

app.get('/', (req, res) => {
  res.send('<h1>home</h1>')
})

app.get('/hello/:name', (req, res) => {
  res.json({ hello: req.params.name, agent: req.get('User-Agent') })
})

app.get('/search', (req, res) => {
  res.json({ q: req.query.q, tags: req.query.tag, page: Number(req.query.page || 1) })
})

app.post('/echo', (req, res) => {
  res.status(201).json({ received: req.body })
})

app.post('/form', (req, res) => {
  res.json(req.body)
})

app.get('/old-home', (req, res) => {
  res.redirect(301, '/')
})

app.get('/login', (req, res) => {
  res.cookie('session', 'abc 123', { httpOnly: true, maxAge: 60000, sameSite: 'lax' })
  res.cookie('prefs', { theme: 'dark' })
  res.json({ ok: true })
})

app.get('/logout', (req, res) => {
  res.clearCookie('session')
  res.status(204).end()
})

app.get('/whoami', (req, res) => {
  res.json({ session: req.cookies.session || null })
})

app.get('/private', requireToken, (req, res) => {
  res.json({ secret: 42, id: req.id })
})

app.get('/boom', (req, res) => {
  throw new Error('exploded')
})

app.get('/teapot', (req, res, next) => {
  const err = new Error('short and stout')
  err.status = 418
  next(err)
})

app.get('/slow', async (req, res) => {
  await new Promise((resolve) => setTimeout(resolve, 5))
  res.type('json').send(JSON.stringify({ slow: true }))
})

app.get('/export', (req, res) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8')
  res.write('id,name\n')
  res.write('1,Ada\n')
  res.end('2,Grace\n')
})

app.delete('/items/:id', (req, res) => {
  res.sendStatus(202)
})

app.use('/users', usersRouter)

app.use((req, res) => {
  res.status(404).json({ error: 'not found', path: req.originalUrl })
})

app.use((err, req, res, next) => {
  res.status(err.status || 500).json({ error: err.message })
})

module.exports = app

import path from 'node:path'
import { fileURLToPath } from 'node:url'

import compression from 'compression'
import cookieParser from 'cookie-parser'
import cors from 'cors'
import express from 'express'
import helmet from 'helmet'

import { requireUser, stamp } from './guards.mjs'
import shop from './routes/shop.js'
import { create, latest, normalize, remove, show, update, validate } from './things.js'

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public')
const app = express()

app.use(helmet())
app.use(cors({ origin: 'https://app.example.com', credentials: true }))
app.use(compression({ threshold: 256 }))
app.use(express.json(), express.urlencoded({ extended: true }))
app.use(cookieParser())
app.use(stamp)

app.get('/health', (req, res) => res.json({ up: true }))

app.get('/big', (req, res) => {
  res.json({ rows: Array.from({ length: 200 }, (_, i) => ({ i, label: `row ${i}` })) })
})

app.get('/prefs', (req, res) => {
  res.cookie('lang', req.query.lang || 'en', { path: '/prefs', secure: true, sameSite: 'strict' })
  res.clearCookie('legacy', { path: '/old' })
  res.json({ cookies: req.cookies })
})

app.post('/things', [validate, normalize], create)
app.route('/things/:id').get(show).put(update).delete(remove)
app.get('/things/latest', latest)

app.get('/maybe/:id', (req, res, next) => {
  if (req.params.id === 'yes') return res.send('found')
  next()
})

app.post('/form', (req, res) => {
  res.json(req.body)
})

app.use('/shop', requireUser, shop)

app.use(express.static(publicDir))

app.use((req, res) => {
  res.status(404).type('html').send(`<h1>Nothing at ${req.path}</h1>`)
})

app.use((err, req, res, next) => {
  if (err.code === 'E_SHOP') return res.status(409).json({ error: err.message })
  next(err)
})

const port = process.env.PORT || 3000
app.listen(port, '127.0.0.1', () => {
  console.log('ready')
})

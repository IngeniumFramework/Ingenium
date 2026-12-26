import express, { type Express, type NextFunction, type Request, type Response } from 'express'

import { apiRouter } from './routes/api.js'

export const app: Express = express()

app.use(express.json({ limit: '4mb' }))

app.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('X-Served-By', 'fixture')
  next()
})

app.get('/', (_req: Request, res: Response) => {
  res.send('ok')
})

app.get('/search', (req: Request, res: Response) => {
  res.json({ query: req.query })
})

app.get('/plain', (_req: Request, res: Response) => {
  res.type('text/plain').send('plain text')
})

app.get('/csv', (_req: Request, res: Response) => {
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.send('a,b\n1,2\n')
})

app.get('/bytes', (_req: Request, res: Response) => {
  res.send(Buffer.from([1, 2, 3]))
})

app.get('/empty', (_req: Request, res: Response) => {
  res.sendStatus(204)
})

app.get('/go', (req: Request, res: Response) => {
  res.redirect(`/search?from=${encodeURIComponent(String(req.query.from ?? ''))}`)
})

app.post('/upload', (req: Request, res: Response) => {
  const body = req.body as { data?: string }
  res.json({ bytes: body.data?.length ?? 0 })
})

app.get('/fail', () => {
  throw new Error('not for the client')
})

app.use('/api', apiRouter)

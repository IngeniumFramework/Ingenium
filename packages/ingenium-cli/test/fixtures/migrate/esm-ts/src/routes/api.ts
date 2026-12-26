import { Router } from 'express'

import { requireKey } from '../middleware/auth.js'
import { itemsRouter } from './items.js'

export const apiRouter: Router = Router()

apiRouter.use(requireKey)

apiRouter.get('/ping', (_req, res) => {
  res.json({ pong: true })
})

apiRouter.use('/items', itemsRouter)

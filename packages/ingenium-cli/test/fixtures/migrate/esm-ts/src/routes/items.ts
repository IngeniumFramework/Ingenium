import { Router } from 'express'

import * as items from '../controllers/items.js'

export const itemsRouter = Router()

itemsRouter.route('/').get(items.list).post(items.create)

itemsRouter.get('/:itemId', items.show)
itemsRouter.put('/:itemId', items.rename)
itemsRouter.delete('/:itemId', items.remove)

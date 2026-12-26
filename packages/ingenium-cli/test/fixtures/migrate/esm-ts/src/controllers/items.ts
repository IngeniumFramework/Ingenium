import type { Request, Response } from 'express'

interface Item {
  id: string
  name: string
}

const store = new Map<string, Item>([['a1', { id: 'a1', name: 'first' }]])

export function list(_req: Request, res: Response): void {
  res.json({ items: [...store.values()] })
}

export function create(req: Request, res: Response): void {
  const { name } = req.body as { name?: unknown }
  if (typeof name !== 'string' || name === '') {
    res.status(422).json({ error: 'name must be a string' })
    return
  }
  const item = { id: `a${store.size + 1}`, name }
  store.set(item.id, item)
  res.status(201).set('Location', `/api/items/${item.id}`).json(item)
}

export async function show(req: Request, res: Response): Promise<void> {
  const item = await Promise.resolve(store.get(req.params.itemId ?? ''))
  if (item === undefined) {
    res.status(404).json({ error: 'no such item' })
    return
  }
  res.json(item)
}

export const rename = (req: Request, res: Response): void => {
  const item = store.get(req.params.itemId ?? '')
  const { name } = req.body as { name?: unknown }
  if (item === undefined || typeof name !== 'string') {
    res.status(400).json({ error: 'bad request' })
    return
  }
  item.name = name
  res.json(item)
}

export function remove(req: Request, res: Response): void {
  store.delete(req.params.itemId ?? '')
  res.status(204).end()
}

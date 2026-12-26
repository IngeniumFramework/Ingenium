const things = new Map([['t1', { id: 't1', title: 'one', tags: [] }]])

export function validate(req, res, next) {
  if (typeof req.body.title !== 'string') {
    return res.status(400).json({ error: 'title is required' })
  }
  next()
}

export function normalize(req, res, next) {
  req.body.title = req.body.title.trim()
  req.body.tags = [].concat(req.body.tags || [])
  next()
}

export function create(req, res) {
  const id = 't' + (things.size + 1)
  things.set(id, { id, title: req.body.title, tags: req.body.tags })
  res.status(201).json(things.get(id))
}

export function show(req, res) {
  const thing = things.get(req.params.id)
  if (!thing) return res.status(404).json({ error: 'unknown thing' })
  res.json(thing)
}

export function update(req, res) {
  const thing = things.get(req.params.id)
  if (!thing) return res.status(404).json({ error: 'unknown thing' })
  Object.assign(thing, { title: req.body.title })
  res.json(thing)
}

export function remove(req, res) {
  things.delete(req.params.id)
  res.status(204).end()
}

export function latest(req, res) {
  res.json({ latest: [...things.keys()].pop() })
}

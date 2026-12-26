// Routes added to an app that arrives as a parameter.
module.exports = function addLateRoutes(app) {
  app.get('/late', (req, res) => {
    res.send('late')
  })
}

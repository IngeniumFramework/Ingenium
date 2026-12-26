var express = require("express");

var router = express.Router();

router.get("/", function (req, res) {
  res.json({ reports: ["q1", "q2"] });
});

router.get("/where", function (req, res) {
  res.json({ path: req.path, baseUrl: req.baseUrl, original: req.originalUrl });
});

module.exports = router;

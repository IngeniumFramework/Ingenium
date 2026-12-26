// An app in ES5 style that mixes what `ingenium migrate` can carry over with
// what it has to leave alone. It starts either way; the routes that were left
// alone answer with an error until they are ported.
var express = require("express");
var cookieParser = require("cookie-parser");
var reports = require("./reports");

var app = express();

app.use(cookieParser("fixture-secret"));

app.get("/ok", function (req, res) {
  res.json({ ok: true });
});

app.get("/negotiate", function (req, res) {
  res.format({
    "text/plain": function () {
      res.send("plain");
    },
    "application/json": function () {
      res.json({ kind: "json" });
    },
  });
});

app.get("/wants", function (req, res) {
  res.json({ json: req.accepts("json") === "json" });
});

app.get("/image", function (req, res) {
  res.type("png").send(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
});

app.get("/sign", function (req, res) {
  res.cookie("token", "t-1", { signed: true });
  res.json({ signed: true });
});

app.get("/back", function (req, res) {
  res.redirect("back");
});

app.get("/method", function (req, res) {
  req.method = "PATCH";
  res.send(req.method);
});

app.get(/^\/numbers\/(\d+)$/, function (req, res) {
  res.json({ n: Number(req.params[0]) });
});

app.get("/pages/:slug?", function (req, res) {
  res.json({ slug: req.params.slug || "index" });
});

app.get(
  "/skip",
  function (req, res, next) {
    next("route");
  },
  function (req, res) {
    res.send("never");
  }
);

app.get("/twice", function (req, res) {
  res.send("first registration");
});

app.get("/twice", function (req, res) {
  res.send("second registration");
});

app.use("/reports", reports);

var port = process.env.PORT || 3000;
var server = app.listen(port, function () {
  console.log("listening");
});

process.on("SIGTERM", function () {
  server.close();
});

import express from "express";
const app = express();
app.get("/health", (req, res)=> res.json({ ok:true }));
app.listen(3000, ()=> console.log("MINI on http://localhost:3000"));

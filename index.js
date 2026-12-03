import express from "express";
import { getRuntime } from "./src/runtime.js";

const app = express();
app.set("trust proxy", 1);

app.use(async (req, res, next) => {
  try {
    const { app: coreApp } = await getRuntime();
    return coreApp(req, res, next);
  } catch (err) {
    return next(err);
  }
});

export default app;
